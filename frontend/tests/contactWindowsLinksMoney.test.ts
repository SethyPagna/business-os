// Contacts windows, links, money and days: one way to close a window, names that lead somewhere are links that do not open the row,
// money reads as everywhere else, days are Cambodia days and a branch choice needs more than one branch. Mounts the real parts.
//
// Run: node tests/contactWindowsLinksMoney.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const pack = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const t = (key: string) => pack[key] ?? key
const OWNER = { id: 7, organization_id: 1, name: 'Owner', role_code: 'admin', role_permissions: { all: true } }
const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(OWNER) } })
const went: string[] = []
const app = {
  t, notify: () => {}, user: OWNER, authReady: true, page: 'contacts', settings: {}, language: 'en', can: () => true,
  hasPermission: () => true, getPermissionTier: () => 'full',
  fmtUSD: (v: unknown) => `$${Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
  fmtKHR: (v: unknown) => `${v}`, usdSymbol: '$', khrSymbol: 'R', exchangeRate: 4100, canWriteToServer: true,
  navigateTo: (page: string) => { went.push(page) },
}

let failed = 0
const mounted: MountedSurface[] = []
async function check(name: string, run: () => Promise<void>): Promise<void> {
  went.length = 0
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
  finally { for (const surface of mounted.splice(0)) await surface.unmount() }
}
async function mount(component: string, props: Record<string, unknown>, doubles: Record<string, Record<string, (...args: never[]) => unknown>> = {}, exportName?: string, context: Record<string, unknown> = app) {
  const surface = await harness.mount({ component: `components/contacts/${component}`, exportName, props, app: context as typeof app, doubles })
  mounted.push(surface)
  await surface.settle()
  return surface
}
const buttons = (surface: MountedSurface, label: string) => surface.findAll((n) => n.tagName === 'BUTTON' && n.textContent.trim() === label)
const closeMarks = (surface: MountedSurface) => surface.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === pack.close)
const links = (surface: MountedSurface, text: string) => surface.findAll((n) => n.tagName === 'A' && n.textContent.trim() === text)
const windows = (surface: MountedSurface) => surface.findAll((n) => n.getAttribute('role') === 'dialog')
const press = async (surface: MountedSurface, node: MemoryNode) => {
  await surface.call(node, 'onClick', [{ button: 0, preventDefault() {}, stopPropagation() {}, defaultPrevented: false }])
  await surface.settle()
}
const branches = (count: number) => [{ id: 1, name: 'Shop', canonical_key: 'shop', is_active: 1 }, { id: 2, name: 'Warehouse', canonical_key: 'warehouse', is_active: 1 }].slice(0, count)
const filterSections = async (surface: MountedSurface) => {
  await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === pack.filters, 'Filters'))
  return surface.findAll((n) => n.getAttribute('data-filter-menu-section') !== null).map((n) => n.getAttribute('data-filter-menu-section'))
}

const bill = { id: 1, legacy_id: 41, source_branch: 'shop', supplier_name: 'Kim Heng', invoice_no: 'B-1', invoice_date: '2026-12-26 03:00:00', due_date: null, taxable_amount_usd: 12000, vat_amount_usd: 345.6, total_amount_usd: 12345.6, amount_paid_usd: 0, outstanding_balance_usd: 12345.6, status: 'Outstanding' }
const receivable = { id: 2, legacy_id: 52, customer_name: 'Dara', customer_code: 'C-2', invoice_no: 'A-2', invoice_date: '2026-12-26 03:00:00', due_date: null, taxable_amount_usd: 10, vat_amount_usd: 0, total_amount_usd: 1234.5, amount_paid_usd: 0, outstanding_balance_usd: 1234.5, status: 'Outstanding', matched_receipt_number: 'RC-77' }
const purchases = { batches: [{ id: 3, product_name: 'Lip balm', received_at: '2026-12-20', received_quantity: 4, unit_cost_usd: 1234.5, remaining_quantity: 1 }], total_batches: 1, totals: {} }

try {
  for (const [tab, add] of [['CustomersTab', pack.add_customer], ['SuppliersTab', pack.add_supplier], ['DeliveryTab', pack.add_delivery_contact]] as const) {
    await check(`${tab}: its form closes by the X only`, async () => {
      const empty = async () => ({ items: [], total: 0, page: 1, pageSize: 25 })
      const surface = await mount(`${tab}.tsx`, { t, notify: () => {}, active: true }, { 'api/contactReadTransport.ts': { getCustomers: empty, getSuppliers: empty, getDeliveryContacts: empty } }, tab)
      await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.textContent.includes(add), `${add} button`))
      await surface.settle({ until: () => closeMarks(surface).length > 0, waitingFor: 'the form window' })
      assert.ok(windows(surface).length, 'the form is open')
      assert.ok(surface.findAll((n) => n.tagName === 'BUTTON' && n.textContent.includes(pack.save)).length, `it has Save; it reads: ${surface.text().slice(0, 600)}`)
      assert.equal(buttons(surface, pack.cancel).length, 0)
      assert.equal(closeMarks(surface).length, 1)
    })
  }

  await check('the contact window has no second Close', async () => {
    const surface = await mount('shared.tsx', { item: { id: 1, name: 'Dara' }, title: 'Dara', fields: [], onClose() {}, onEdit() {}, t }, {}, 'DetailModal')
    assert.equal(buttons(surface, pack.close).length, 0)
    assert.equal(closeMarks(surface).length, 1)
  })

  await check('the import window has no second Close', async () => {
    const surface = await mount('ContactImportModal.tsx', { type: 'customers', onClose() {} })
    assert.equal(buttons(surface, pack.close).length, 0)
  })

  await check('supplier bills: money with separators, the supplier is a link that opens its row nothing, the branch choice needs two branches', async () => {
    const opened: string[] = []
    const surface = await mount('ApInvoicesSection.tsx', { t, onSupplier: (name: string) => opened.push(name) }, {
      'api/contactReadTransport.ts': { getSupplierApInvoices: async () => ({ invoices: [bill], total_invoices: 1, totals: { total_usd: 12345.6, outstanding_usd: 12345.6 } }) },
      'api/branchTransport.ts': { getBranches: async () => branches(1) },
    })
    assert.match(surface.text(), /\$12,345\.60/)
    assert.doesNotMatch(surface.text(), /\$12345/)
    assert.equal(links(surface, 'Kim Heng').length, 2, 'table and phone row')
    await press(surface, links(surface, 'Kim Heng')[0])
    assert.deepEqual(opened, ['Kim Heng'])
    assert.equal(windows(surface).length, 0, 'the row did not open')
    assert.ok(!(await filterSections(surface)).includes('branch'))
  })

  await check('supplier bills without cost view: the old status word is the translated mark', async () => {
    const surface = await harness.mount({
      component: 'components/contacts/ApInvoicesSection.tsx', props: { t: (key: string) => key === 'ap_outstanding' ? 'OWED-MARK' : t(key) },
      app: { ...app, user: { id: 9, organization_id: 1, name: 'Staff', role_code: 'employee', permissions: { contacts_suppliers: true } } },
      doubles: { 'api/contactReadTransport.ts': { getSupplierApInvoices: async () => ({ invoices: [bill], total_invoices: 1, totals: {} }) }, 'api/branchTransport.ts': { getBranches: async () => branches(2) } },
    })
    mounted.push(surface)
    await surface.settle()
    assert.match(surface.text(), /OWED-MARK/)
    assert.doesNotMatch(surface.text(), /Outstanding/)
  })

  await check('customer invoices: the customer is a link that does not open the row', async () => {
    const opened: string[] = []
    const surface = await mount('ArInvoicesSection.tsx', { t, onCustomer: (name: string) => opened.push(name) }, {
      'api/contactReadTransport.ts': { getCustomerReceivables: async () => ({ invoices: [receivable], total_invoices: 1, totals: {}, meta: {} }) },
    })
    assert.match(surface.text(), /\$1,234\.50/)
    await press(surface, links(surface, 'Dara')[0])
    assert.deepEqual(opened, ['Dara'])
    assert.equal(windows(surface).length, 0)
    await surface.click(surface.find((n) => n.tagName === 'TR' && n.textContent.includes('Dara'), 'invoice row'))
    await press(surface, links(surface, 'RC-77')[0])
    assert.deepEqual(went, ['sales'])
    assert.equal(windows(surface).length, 0, 'the window closes on the way')
  })

  await check('received-from-supplier report: the product is a link, money has separators', async () => {
    const left: string[] = []
    const surface = await mount('SupplierPurchasesModal.tsx', { supplierId: 1, supplierName: 'Kim Heng', t, onClose() {}, navigate: (page: string) => left.push(page), fetchPurchases: async () => purchases })
    assert.match(surface.text(), /\$1,234\.50/)
    await press(surface, links(surface, 'Lip balm')[0])
    assert.deepEqual(left, ['products'])
    assert.equal(windows(surface).length, 1, 'only the report itself, no line window')
  })

  await check('customer purchases report: the receipt leads to the sale', async () => {
    const left: string[] = []
    const surface = await mount('CustomerPurchasesReportModal.tsx', { customerId: 1, customerName: 'Dara', t, onClose() {}, navigate: (page: string) => left.push(page) }, {
      'api/salesTransport.ts': { getCustomerSalesReport: async () => ({ sales: [{ id: 5, receipt_number: 'RC-5', created_at: '2026-12-26 03:00:00', branch_name: 'Shop', status: 'completed', total_usd: 2500 }], total_sales: 1, totals: { tx_count: 1, collected_usd: 2500, discount_usd: 0, membership_discount_usd: 0, points_redeemed: 0 } }) },
    })
    assert.match(surface.text(), /\$2,500\.00/)
    await press(surface, links(surface, 'RC-5')[0])
    assert.deepEqual(left, ['sales'])
  })

  await check('delivery report: a late-evening UTC time is the next Cambodia day', async () => {
    const surface = await mount('DeliveryContactReportModal.tsx', { contactId: 1, contactName: 'Rider', t, onClose() {} }, {
      'api/salesTransport.ts': { getDeliveryContactReport: async () => ({ contacts: [{ deliveries: 1, charged_fee_usd: 1500, absorbed_fee_usd: 0, last_delivery_at: '2026-12-26 20:30:00' }] }) },
    })
    assert.match(surface.text(), /27\/12\/2026/)
    assert.doesNotMatch(surface.text(), /2026-12-26/)
    assert.match(surface.text(), /\$1,500\.00/)
  })

  await check('stock-in invoices: one branch means no branch choice, a product line leads to the product', async () => {
    const surface = await mount('StockInInvoicesSection.tsx', { t }, {
      'api/contactReadTransport.ts': {
        getStockInInvoiceReport: async () => ({ invoices: [{ supplier_key: 'id:3', supplier_name: 'Linked Co', received_day: '2026-12-26', line_count: 1, units_received: 1, cost_usd: 1, lines_without_cost: 0, credit_lines: 0 }], total_invoices: 1, totals: {}, meta: { branches: branches(1) } }),
        getStockInInvoiceLines: async () => ({ lines: [{ id: 11, product_name: 'Lip balm' }], total_lines: 1 }),
      },
    })
    assert.ok(!(await filterSections(surface)).includes('branch'))
    await surface.click(surface.find((n) => n.tagName === 'TR' && n.textContent.includes('Linked Co'), 'invoice row'))
    await press(surface, links(surface, 'Lip balm')[0])
    assert.deepEqual(went, ['products'])
    assert.equal(windows(surface).length, 0)
  })
  const listed = async () => ({ items: [{ id: 1, name: 'Dara', phone: '012000001', created_at: '2026-12-20 03:00:00' }], total: 1, page: 1, pageSize: 25 })
  const sale = { id: 5, receipt_number: 'RC-5', created_at: '2026-12-26 03:00:00', branch_name: 'Shop', status: 'completed', total_usd: 2 }
  const without = (section: string) => ({ ...app, can: (name: string, action: string) => !(name === section && action === 'view') })
  const button = (surface: MountedSurface, label: string) => surface.find((n) => n.tagName === 'BUTTON' && n.textContent.trim() === label, label)
  const openPurchases = async (surface: MountedSurface, label: string, shown: string) => {
    await surface.click(surface.find((n) => n.tagName === 'TD' && n.textContent === 'Dara', 'the name cell'))
    await surface.settle({ until: () => surface.findAll((n) => n.tagName === 'BUTTON' && n.textContent.trim() === label).length > 0, waitingFor: `the ${label} button` })
    await surface.click(button(surface, label))
    await surface.settle({ until: () => surface.text().includes(shown), waitingFor: shown })
  }

  for (const [tab, section, label, shown, doubles] of [
    ['CustomersTab', 'sales', pack.customer_purchases, 'RC-5', { 'api/contactReadTransport.ts': { getCustomers: listed }, 'api/salesTransport.ts': { getCustomerSalesReport: async () => ({ sales: [sale], total_sales: 1, totals: { tx_count: 1 } }) } }],
    ['SuppliersTab', 'products', pack.supplier_purchases, 'Lip balm', { 'api/contactReadTransport.ts': { getSuppliers: listed, getSupplierPurchases: async () => purchases } }],
  ] as const) {
    await check(`${tab}: a purchase report links only for a person who may open the page`, async () => {
      for (const [context, count] of [[app, true], [without(section), false]] as const) {
        const surface = await mount(`${tab}.tsx`, { t, notify: () => {}, active: true }, doubles, tab, context)
        await openPurchases(surface, label, shown)
        assert.equal(links(surface, shown).length > 0, count, count ? 'a link' : 'plain text')
        await surface.unmount()
      }
    })
  }

  await check('customer invoices: the matching sale is plain text without the right to sales, and can be copied either way', async () => {
    const copied: string[] = []
    Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text) } } })
    for (const [context, linked] of [[app, 1], [without('sales'), 0]] as const) {
      const surface = await mount('ArInvoicesSection.tsx', { t, onCustomer: () => {} }, {
        'api/contactReadTransport.ts': { getCustomerReceivables: async () => ({ invoices: [receivable], total_invoices: 1, totals: {}, meta: {} }) },
      }, undefined, context)
      await surface.click(surface.find((n) => n.tagName === 'TR' && n.textContent.includes('Dara'), 'invoice row'))
      assert.equal(links(surface, 'RC-77').length, linked)
      assert.equal(surface.text().includes('RC-77'), true)
      await press(surface, surface.find((n) => n.getAttribute('data-receipt-copy') !== null, 'Copy'))
      await surface.unmount()
    }
    assert.deepEqual(copied, ['RC-77', 'RC-77'])
  })

  await check('customer purchases: each receipt can be copied', async () => {
    const surface = await mount('CustomerPurchasesReportModal.tsx', { customerId: 1, customerName: 'Dara', t, onClose() {}, navigate: () => {} }, {
      'api/salesTransport.ts': { getCustomerSalesReport: async () => ({ sales: [sale], total_sales: 1, totals: { tx_count: 1 } }) },
    })
    await surface.settle({ until: () => surface.text().includes('RC-5'), waitingFor: 'RC-5' })
    assert.equal(surface.findAll((n) => n.getAttribute('data-receipt-copy') !== null).length, 2, 'table and phone row')
  })

  await check('stock-in invoices: a product name is plain text without the right to products', async () => {
    const staff = { id: 9, organization_id: 1, name: 'Staff', role_code: 'employee', permissions: { contacts: true, contacts_suppliers: true } }
    const surface = await mount('StockInInvoicesSection.tsx', { t }, {
      'api/contactReadTransport.ts': {
        getStockInInvoiceReport: async () => ({ invoices: [{ supplier_key: 'id:3', supplier_name: 'Linked Co', received_day: '2026-12-26', line_count: 1, units_received: 1, cost_usd: 1, lines_without_cost: 0, credit_lines: 0 }], total_invoices: 1, totals: {}, meta: {} }),
        getStockInInvoiceLines: async () => ({ lines: [{ id: 11, product_name: 'Lip balm' }], total_lines: 1 }),
      },
    }, undefined, { ...without('products'), user: staff })
    await surface.click(surface.find((n) => n.tagName === 'TR' && n.textContent.includes('Linked Co'), 'invoice row'))
    assert.equal(surface.text().includes('Lip balm'), true)
    assert.equal(links(surface, 'Lip balm').length, 0)
  })

  for (const [tab, chips, read, ledger, name, jump] of [
    ['CustomersTab', [pack.invoices], 'getCustomers', { getCustomerReceivables: async () => ({ invoices: [receivable], total_invoices: 1, totals: {}, meta: {} }) }, 'Dara', 'getCustomers'],
    ['SuppliersTab', [pack.supplier_bills], 'getSuppliers', { getSupplierApInvoices: async () => ({ invoices: [bill], total_invoices: 1, totals: {} }) }, 'Kim Heng', 'getSuppliers'],
  ] as const) {
    await check(`${tab}: a name pressed in the invoices shows that person, past any directory filter`, async () => {
      const asked: Array<Record<string, unknown>> = []
      const surface = await mount(`${tab}.tsx`, { t, notify: () => {}, active: true }, {
        'api/contactReadTransport.ts': { [read]: async (query: Record<string, unknown>) => { asked.push(query); return listed() }, ...ledger },
        'api/branchTransport.ts': { getBranches: async () => [] },
      }, tab)
      await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === pack.filters, 'Filters'))
      const gender = () => surface.find((n) => n.getAttribute('data-filter-menu-section') === 'gender', 'gender filter')
      if (!gender().querySelectorAll('[data-filter-choice]').length) await surface.click(gender().querySelector('[data-filter-value]')!)
      await surface.click(gender().querySelectorAll('[data-filter-choice]').find((n) => n.getAttribute('data-filter-choice') === 'gender-male')!)
      assert.equal(asked.at(-1)!.gender, 'male')
      for (const chip of chips) await surface.click(button(surface, chip))
      await surface.settle({ until: () => links(surface, name).length > 0, waitingFor: 'the invoice list' })
      await press(surface, links(surface, name)[0])
      await surface.settle({ until: () => asked.at(-1)!.search === name, waitingFor: jump })
      assert.equal(asked.at(-1)!.gender, undefined)
    })
  }
} finally {
  await harness.close()
}
if (failed) process.exit(1)
console.log('contactWindowsLinksMoney: all checks passed')
