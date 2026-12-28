// Contacts filters take several choices, and "All" stands alone (owner, 27 Dec 2026). Mounts the real tabs and ledgers and reads what
// they ask the server for and what they draw.
//
// Run: node tests/contactFilterPicks.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { queueEntitySearch } from '../src/components/shared/entityLinkFocus.ts'
import { createHarness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const pack = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const t = (key: string) => pack[key] ?? key
const USER = { id: 7, organization_id: 1, name: 'Owner', role_code: 'admin' }
const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(USER) }, observe: ['components/contacts/contactDuplicates.ts'] })
const app = {
  t, notify: () => {}, user: { ...USER, role_permissions: { all: true } }, authReady: true, page: 'contacts', settings: {}, language: 'en', can: () => true,
  hasPermission: () => true, getPermissionTier: () => 'full', fmtUSD: (v: unknown) => `$${Number(v || 0).toFixed(2)}`, fmtKHR: (v: unknown) => `${v}`,
  usdSymbol: '$', khrSymbol: 'R', exchangeRate: 4100, canWriteToServer: true,
}
type Query = Record<string, unknown>
let failed = 0
const mounted: MountedSurface[] = []
async function check(name: string, run: () => Promise<void>): Promise<void> {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
  finally { for (const surface of mounted.splice(0)) await surface.unmount() }
}
async function mount(component: string, exportName: string | undefined, props: Record<string, unknown>, doubles: Record<string, Record<string, (...args: never[]) => unknown>>) {
  const surface = await harness.mount({ component, exportName, props, app, doubles })
  mounted.push(surface)
  await surface.settle()
  return surface
}

const section = (surface: MountedSurface, id: string) => surface.find((n) => n.getAttribute('data-filter-menu-section') === id, `${id} filter`)
async function openFilters(surface: MountedSurface) {
  if (surface.findAll((n) => n.getAttribute('data-filter-menu-section') !== null).length) return
  await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === pack.filters, 'Filters button'))
}
async function openSection(surface: MountedSurface, id: string) {
  await openFilters(surface)
  if (!section(surface, id).querySelectorAll('[data-filter-choice]').length) await surface.click(section(surface, id).querySelector('[data-filter-value]')!)
}
async function pick(surface: MountedSurface, id: string, choice: string) {
  await openSection(surface, id)
  const row = section(surface, id).querySelectorAll('[data-filter-choice]').find((n) => n.getAttribute('data-filter-choice') === choice)
  assert.ok(row, `${id} offers ${choice}`)
  await surface.click(row)
}
const chosen = (surface: MountedSurface, id: string) => section(surface, id).querySelectorAll('[aria-selected="true"]').map((n) => n.getAttribute('data-filter-choice'))
const words = (node: MemoryNode) => node.textContent.replace(/\s+/g, ' ')

const people = (names: string[]) => names.map((name, index) => ({ id: index + 1, name, phone: `01200000${index}`, gender: index % 2 ? 'female' : 'male', created_at: '2026-12-20 03:00:00' }))

const directories = [
  { tab: 'CustomersTab', read: 'getCustomers' },
  { tab: 'SuppliersTab', read: 'getSuppliers' },
  { tab: 'DeliveryTab', read: 'getDeliveryContacts' },
]

try {
  for (const { tab, read } of directories) {
    await check(`${tab}: two genders are asked for together, the list returns to page 1, All clears them`, async () => {
      const asked: Query[] = []
      const surface = await mount(`components/contacts/${tab}.tsx`, tab, { t, notify: () => {}, active: true }, {
        'api/contactReadTransport.ts': { [read]: async (query: Query) => { asked.push(query); return { items: people(['Dara', 'Sokha', 'Vanna']), total: 120, page: query.page, pageSize: query.pageSize } } },
      })
      await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === pack.next, 'Next page'))
      assert.equal(asked.at(-1)!.page, 2, 'page 2 is shown before filtering')
      await pick(surface, 'gender', 'gender-male')
      assert.equal(asked.at(-1)!.gender, 'male', 'one choice is the plain value')
      assert.equal(asked.at(-1)!.page, 1, 'a new filter starts at page 1')
      await pick(surface, 'gender', 'gender-female')
      assert.equal(asked.at(-1)!.gender, '["male","female"]')
      assert.deepEqual(chosen(surface, 'gender'), ['gender-male', 'gender-female'])
      assert.equal(section(surface, 'gender').querySelectorAll('[data-filter-tick]').length, 4, 'every choice but All is a tick box')
      await pick(surface, 'gender', 'gender-all')
      assert.equal(asked.at(-1)!.gender, undefined)
      assert.deepEqual(chosen(surface, 'gender'), ['gender-all'])
    })
  }

  await check('a link to a customer shows that customer whatever was filtered before, and the same link works a second time', async () => {
    const asked: Query[] = []
    // The window of the test hands no events on: the page's own listener is called instead.
    const listeners = new Set<() => void>()
    const target = window as unknown as Record<'addEventListener' | 'removeEventListener', (type: string, listener: () => void) => void>
    const { addEventListener, removeEventListener } = target
    target.addEventListener = (type, listener) => { if (type === 'bos:entity-focus') listeners.add(listener) }
    target.removeEventListener = (type, listener) => { if (type === 'bos:entity-focus') listeners.delete(listener) }
    try {
    const surface = await mount('components/contacts/Contacts.tsx', undefined, {}, {
      'api/contactReadTransport.ts': { getCustomers: async (query: Query) => { asked.push(query); return { items: people(['Dara', 'Sokha']), total: 2, page: 1, pageSize: 20, availableYears: ['2026'] } }, getCustomerIdentityById: async (id: number) => ({ items: [{ id, name: 'Dara New' }] }) },
    })
    await surface.waitFor(() => asked.length > 0, 'the customers')
    const arrive = async () => { queueEntitySearch('contacts', 'Dara', 'hub:contacts:customers'); await act(async () => { for (const listener of [...listeners]) listener() }); await surface.waitFor(() => asked.at(-1)!.q === 'Dara' || asked.at(-1)!.search === 'Dara', 'the search of the link') }
    const box = () => surface.find((n) => n.tagName === 'INPUT' && (n as unknown as { value: string }).value === 'Dara', 'the search box')
    await pick(surface, 'gender', 'gender-female')
    assert.equal(asked.at(-1)!.gender, 'female')
    await arrive()
    assert.equal(asked.at(-1)!.gender, undefined, 'the old filter does not hide the customer')
    await surface.type(box(), '')
    await surface.waitFor(() => !asked.at(-1)!.q && !asked.at(-1)!.search, 'the whole list')
    await arrive()
    assert.equal(Boolean(box()), true)
    // From a sale made before the customer was renamed: the list is searched by the name the record has now.
    queueEntitySearch('contacts', 'Dara', 'hub:contacts:customers', { customerId: 9 })
    await act(async () => { for (const listener of [...listeners]) listener() })
    await surface.waitFor(() => (asked.at(-1)!.q ?? asked.at(-1)!.search) === 'Dara New', 'the present name')
    } finally { Object.assign(target, { addEventListener, removeEventListener }) }
  })

  await check('DeliveryTab: the gender filter is the server\'s; the rows it sends are all drawn and the count is its total', async () => {
    const asked: Query[] = []
    const surface = await mount('components/contacts/DeliveryTab.tsx', 'DeliveryTab', { t, notify: () => {}, active: true }, {
      // The server has already filtered; a row whose stored gender is written differently must not be hidden again.
      'api/contactReadTransport.ts': { getDeliveryContacts: async (query: Query) => { asked.push(query); return { items: [{ id: 1, name: 'Rider Upper', gender: 'Male', created_at: '2026-12-20 03:00:00' }, { id: 2, name: 'Rider Lower', gender: 'male', created_at: '2025-01-02 03:00:00' }], total: 41, page: query.page, pageSize: query.pageSize, availableYears: ['2026', '2025', '2024'] } } },
    })
    await pick(surface, 'gender', 'gender-male')
    assert.equal(asked.at(-1)!.gender, 'male')
    assert.match(surface.text(), /Rider Upper/)
    assert.match(surface.text(), /Rider Lower/)
    await openFilters(surface)
    await surface.click(section(surface, 'sort').querySelector('[data-filter-value]')!)
    assert.ok(section(surface, 'sort').querySelectorAll('[data-filter-choice]').some((n) => /2024/.test(n.textContent)), 'the years come from the server, not from the page on screen')
  })

  const many = Array.from({ length: 120 }, (_, index) => ({ key: `name ${String(index).padStart(3, '0')}`, name: `Name ${String(index).padStart(3, '0')}` }))

  await check('Customer invoices: one Filters button; several customers and statuses are asked for, the long name list says what it shows', async () => {
    const asked: Query[] = []
    const surface = await mount('components/contacts/ArInvoicesSection.tsx', undefined, { t }, {
      'api/contactReadTransport.ts': { getCustomerReceivables: async (query: Query) => { asked.push(query); return { invoices: [], totals: {}, total_invoices: 0, meta: { customers: many } } } },
    })
    assert.equal(surface.findAll((n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'ar-customer-filter').length, 0, 'no separate name box')
    await openSection(surface, 'customer')
    assert.equal(section(surface, 'customer').querySelectorAll('[data-filter-choice]').length, 51, 'All and the first 50 names')
    assert.match(words(section(surface, 'customer')), /50 of 120\. Type to find others\./)
    await surface.type(section(surface, 'customer').querySelector('input')!, 'name 119')
    await pick(surface, 'customer', 'name 119')
    await surface.type(section(surface, 'customer').querySelector('input')!, 'name 003')
    await pick(surface, 'customer', 'name 003')
    await surface.type(section(surface, 'customer').querySelector('input')!, '')
    assert.equal(asked.at(-1)!.customer, '["name 119","name 003"]')
    const order = () => section(surface, 'customer').querySelectorAll('[data-filter-choice]').slice(1, 6).map((n) => n.getAttribute('data-filter-choice'))
    // A ticked row stays where it was; a picked name the list does not reach stands on top, so it can be taken off.
    assert.deepEqual(order(), ['name 119', 'name 000', 'name 001', 'name 002', 'name 003'])
    assert.match(words(section(surface, 'customer')), /50 of 120\. Type to find others\./)
    await pick(surface, 'customer', 'name 002')
    assert.deepEqual(order(), ['name 119', 'name 000', 'name 001', 'name 002', 'name 003'], 'ticking moves nothing')
    await pick(surface, 'customer', 'name 002')
    // Opened again, the picked names come first.
    await surface.click(section(surface, 'customer').querySelector('[data-filter-value]')!)
    await openSection(surface, 'customer')
    assert.deepEqual(order().slice(0, 2), ['name 119', 'name 003'])
    assert.match(section(surface, 'customer').querySelector('[data-filter-value]')!.textContent, /Name 119 \+1/)
    await pick(surface, 'status', 'outstanding')
    await pick(surface, 'status', 'settled')
    assert.equal(asked.at(-1)!.status, '["outstanding","settled"]')
    assert.equal(asked.at(-1)!.page, 1)
    assert.match(surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === pack.filters, 'Filters').getAttribute('title')!, /\(2\)/, 'two filters are counted')
    await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.textContent === pack.clear, 'Clear'))
    assert.equal(asked.at(-1)!.customer, '')
    assert.equal(asked.at(-1)!.status, '')
  })

  await check('Clear in the Filters panel leaves the dates, and a picked name keeps its label after the list drops it', async () => {
    const asked: Query[] = []
    let names = many.slice(0, 3)
    const surface = await mount('components/contacts/ArInvoicesSection.tsx', undefined, { t }, {
      'api/contactReadTransport.ts': { getCustomerReceivables: async (query: Query) => { asked.push(query); return { invoices: [], totals: {}, total_invoices: 0, meta: { customers: names } } } },
    })
    await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.textContent === pack.today, 'Today preset'))
    const from = asked.at(-1)!.from
    assert.ok(from, 'a day is set')
    names = many.slice(1, 3)
    await pick(surface, 'customer', 'name 000')
    const value = () => section(surface, 'customer').querySelector('[data-filter-value]')!.textContent
    assert.equal(value().includes('Name 000'), true, value())
    assert.equal(value().includes('name 000'), false, 'never the raw key')
    assert.equal(words(section(surface, 'customer')).includes('name 000'), false)
    await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.textContent === pack.clear, 'Clear'))
    assert.equal(asked.at(-1)!.customer, '')
    assert.equal(asked.at(-1)!.from, from, 'the dates are not in the panel, so Clear leaves them')
  })

  for (const [component, read] of [['ApInvoicesSection', 'getSupplierApInvoices'], ['StockInInvoicesSection', 'getStockInInvoiceReport']] as const) {
    await check(`${component}: Clear leaves the dates`, async () => {
      const asked: Query[] = []
      const surface = await mount(`components/contacts/${component}.tsx`, undefined, { t }, {
        'api/contactReadTransport.ts': { [read]: async (query: Query) => { asked.push(query); return { invoices: [], totals: {}, total_invoices: 0, meta: { suppliers: [{ key: 'id:3', name: 'Kim' }] } } } },
        'api/branchTransport.ts': { getBranches: async () => [] },
      })
      await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.textContent === pack.today, 'Today preset'))
      const from = asked.at(-1)!.from
      assert.ok(from, 'a day is set')
      await pick(surface, 'supplier', 'id:3')
      await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.textContent === pack.clear, 'Clear'))
      assert.equal(asked.at(-1)!.supplier, '')
      assert.equal(asked.at(-1)!.from, from)
    })
  }

  await check('A name list stops at 50 choices and says so', async () => {
    const asked: Query[] = []
    const surface = await mount('components/contacts/ArInvoicesSection.tsx', undefined, { t }, {
      'api/contactReadTransport.ts': { getCustomerReceivables: async (query: Query) => { asked.push(query); return { invoices: [], totals: {}, total_invoices: 0, meta: { customers: many } } } },
    })
    await openSection(surface, 'customer')
    for (let index = 0; index < 50; index += 1) await pick(surface, 'customer', many[index].key)
    assert.match(words(section(surface, 'customer')), /Up to 50 choices\./)
    await surface.type(section(surface, 'customer').querySelector('input')!, many[50].key)
    const rest = section(surface, 'customer').querySelectorAll('[data-filter-choice]').find((n) => n.getAttribute('data-filter-choice') === many[50].key)!
    assert.ok(rest.hasAttribute('disabled'), 'a 51st name cannot be picked')
  })

  await check('Supplier bills: several branches, suppliers and statuses', async () => {
    const asked: Query[] = []
    const surface = await mount('components/contacts/ApInvoicesSection.tsx', undefined, { t }, {
      'api/contactReadTransport.ts': { getSupplierApInvoices: async (query: Query) => { asked.push(query); return { invoices: [], totals: {}, total_invoices: 0, meta: { suppliers: many.slice(0, 3) } } } },
      'api/branchTransport.ts': { getBranches: async () => [{ id: 1, name: 'Shop', canonical_key: 'shop', is_active: 1 }, { id: 2, name: 'Warehouse', canonical_key: 'warehouse', is_active: 1 }] },
    })
    await pick(surface, 'supplier', 'name 000')
    await pick(surface, 'supplier', 'name 002')
    assert.equal(asked.at(-1)!.supplier, '["name 000","name 002"]')
    assert.doesNotMatch(words(section(surface, 'supplier')), /Type to find others/, 'a short list is whole')
    await pick(surface, 'branch', 'warehouse')
    await pick(surface, 'branch', 'shop')
    assert.equal(asked.at(-1)!.branch, '["warehouse","shop"]')
    await pick(surface, 'status', 'outstanding')
    assert.equal(asked.at(-1)!.status, 'outstanding')
  })

  await check('Stock-in invoices: several branches and suppliers, and an opened invoice\'s lines keep the same branches', async () => {
    const asked: Query[] = []
    const lines: Query[] = []
    const group = { supplier_key: 'id:3', supplier_name: 'Kim Heng', received_day: '2026-12-20', line_count: 1, units_received: 2, cost_usd: 4, lines_without_cost: 0, credit_lines: 0, branch_ids: '1' }
    const surface = await mount('components/contacts/StockInInvoicesSection.tsx', undefined, { t }, {
      'api/contactReadTransport.ts': {
        getStockInInvoiceReport: async (query: Query) => { asked.push(query); return { invoices: [group], totals: {}, total_invoices: 1, meta: { branches: [{ id: 1, name: 'Shop' }, { id: 2, name: 'Warehouse' }], suppliers: [{ key: 'id:3', name: 'Kim Heng' }, { key: 'id:4', name: 'Kim Heng' }, { key: 'name:foo, bar', name: 'Foo, Bar' }] } } },
        getStockInInvoiceLines: async (query: Query) => { lines.push(query); return { lines: [], total_lines: 0 } },
      },
    })
    await pick(surface, 'supplier', 'id:4')
    assert.equal(asked.at(-1)!.supplier, 'id:4', 'two suppliers of one name are two choices')
    await pick(surface, 'supplier', 'id:4')
    await pick(surface, 'branch', '1')
    await pick(surface, 'branch', '2')
    await pick(surface, 'supplier', 'none')
    await pick(surface, 'supplier', 'name:foo, bar')
    assert.equal(asked.at(-1)!.branch_id, '["1","2"]')
    assert.equal(asked.at(-1)!.supplier, '["none","name:foo, bar"]')
    assert.equal(surface.findAll((n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'stock-in-invoice-supplier').length, 0, 'no separate supplier box')
    await surface.click(surface.find((n) => n.tagName === 'TR' && /Kim Heng/.test(n.textContent), 'invoice row'))
    assert.equal(lines.at(-1)!.branch_id, '["1","2"]')
  })

  await check('Conflicts: two types together show both, All shows every type', async () => {
    const cluster = (value: string, severity: string) => ({ type: 'name', value, severity, contacts: [{ id: 1, name: `${value} A` }, { id: 2, name: `${value} B` }] })
    const surface = await mount('components/contacts/DuplicatesTab.tsx', undefined, { t, notify: () => {} }, {
      'components/contacts/contactDuplicates.ts': { getContactDuplicateClusters: async () => [cluster('phonecase', 'phone_conflict'), cluster('exactcase', 'exact_match'), cluster('namecase', 'name_only')] },
    })
    await pick(surface, 'type', 'phone_conflict')
    assert.doesNotMatch(surface.text(), /exactcase A/)
    await pick(surface, 'type', 'name_only')
    assert.match(surface.text(), /phonecase A/)
    assert.match(surface.text(), /namecase A/)
    assert.doesNotMatch(surface.text(), /exactcase A/)
    await pick(surface, 'type', 'all')
    assert.match(surface.text(), /exactcase A/)
  })

  await check('The import preview says it shows only the first rows', async () => {
    const csv = ['name,phone', ...Array.from({ length: 7 }, (_, index) => `Person ${index},01200000${index}`)].join('\n')
    Object.assign(window as unknown as Record<string, unknown>, { api: { openCSVDialog: async () => ({ content: csv, name: 'people.csv' }) } })
    const surface = await mount('components/contacts/ContactImportModal.tsx', undefined, { type: 'customer', onClose: () => {}, onDone: () => {} }, {})
    await surface.click(surface.button(pack.choose_csv_file), { until: () => /Person 2/.test(surface.text()), waitingFor: 'the preview' })
    assert.doesNotMatch(surface.text(), /Person 3/)
    assert.match(surface.text(), /First 3 of 7 rows\./)
  })

  await check('The contact picker says when it shows fewer than there are', async () => {
    const contacts = Array.from({ length: 12 }, (_, index) => ({ id: index + 1, name: `Supplier ${index}` }))
    for (const [props, expected] of [[{ contacts }, /8 of 12\. Type to find others\./], [{ contacts, total: 1234 }, /8 of 1,234\. Type to find others\./]] as const) {
      const surface = await mount('components/contacts/ContactPicker.tsx', undefined, { ...props, value: '', onChange: () => {} }, {})
      await surface.call(surface.find((n) => n.tagName === 'INPUT', 'picker box'), 'onFocus', [])
      assert.match(words(surface.body), expected)
      await surface.unmount()
    }
    const whole = await mount('components/contacts/ContactPicker.tsx', undefined, { contacts: contacts.slice(0, 5), value: '', onChange: () => {} }, {})
    await whole.call(whole.find((n) => n.tagName === 'INPUT', 'picker box'), 'onFocus', [])
    assert.doesNotMatch(words(whole.body), /Type to find others/)
  })
} finally {
  await harness.close()
}

if (failed) { console.error(`${failed} check(s) failed`); process.exit(1) }
console.log('\ncontactFilterPicks: all checks passed')
