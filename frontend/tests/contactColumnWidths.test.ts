// The columns of every Contacts table can be dragged, each table keeps its own widths, and nothing changes before the first drag.
//
// Run: node tests/contactColumnWidths.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, type Double, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const pack = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const t = (key: string) => pack[key] ?? key
const USER = { id: 7, organization_id: 1, name: 'Owner', role_code: 'admin' }
const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(USER) } })
const app = {
  t, notify: () => {}, user: { ...USER, role_permissions: { all: true } }, authReady: true, page: 'contacts', settings: {}, language: 'en', can: () => true,
  hasPermission: () => true, getPermissionTier: () => 'full', fmtUSD: (v: unknown) => `$${Number(v || 0).toFixed(2)}`, fmtKHR: (v: unknown) => `${v}`,
  usdSymbol: '$', khrSymbol: 'R', exchangeRate: 4100, canWriteToServer: true, navigateTo: () => {},
}
let failed = 0
const person = { id: 1, name: 'Dara', phone: '012000001', created_at: '2026-12-20 03:00:00' }
const invoice = { id: 1, legacy_id: 1, invoice_no: 'A-1', supplier_name: 'Kim', customer_name: 'Dara', invoice_date: '2026-12-20', source_branch: 'shop', total_amount_usd: 5, total_usd: 5, status: 'Outstanding' }
const group = { supplier_key: 'id:3', supplier_name: 'Kim', received_day: '2026-12-20', line_count: 1, units_received: 3, cost_usd: 9, lines_without_cost: 0, credit_lines: 0 }
const listed = { total_invoices: 1, invoices: [invoice], totals: {}, meta: {}, ledger_ready: true }

const tables: Array<{ component: string; named?: string; table: string; first: string; read: Record<string, Double> }> = [
  { component: 'CustomersTab', named: 'CustomersTab', table: 'contacts_customers', first: 'name', read: { getCustomers: async () => ({ items: [person], total: 1 }) } },
  { component: 'SuppliersTab', named: 'SuppliersTab', table: 'contacts_suppliers', first: 'name', read: { getSuppliers: async () => ({ items: [person], total: 1 }) } },
  { component: 'DeliveryTab', named: 'DeliveryTab', table: 'contacts_delivery', first: 'name', read: { getDeliveryContacts: async () => ({ items: [person], total: 1 }) } },
  { component: 'ArInvoicesSection', table: 'contacts_customer_invoices', first: 'date', read: { getCustomerReceivables: async () => listed } },
  { component: 'ApInvoicesSection', table: 'contacts_supplier_bills', first: 'date', read: { getSupplierApInvoices: async () => listed } },
  { component: 'StockInInvoicesSection', table: 'contacts_stock_in', first: 'date', read: { getStockInInvoiceReport: async () => ({ invoices: [group], total_invoices: 1, totals: {}, meta: {} }) } },
]

try {
  for (const { component, named, table, first, read } of tables) {
    let surface: MountedSurface | null = null
    try {
      window.localStorage.removeItem(`bos_table_widths_${table}.v1.u7`)
      surface = await harness.mount({
        component: `components/contacts/${component}.tsx`, exportName: named, app, props: { t, notify: () => {}, active: true },
        doubles: { 'api/contactReadTransport.ts': read, 'api/branchTransport.ts': { getBranches: async () => [] } },
      })
      await surface.settle()
      const head = () => surface!.find((n) => n.tagName === 'TH' && n.getAttribute('data-column') === first, `${first} heading`)
      const grid = () => surface!.find((n) => n.tagName === 'TABLE', 'table')
      const heads = surface.findAll((n) => n.tagName === 'TH' && n.getAttribute('data-column') !== null)
      const grips = surface.findAll((n) => n.getAttribute('data-column-resize') !== null)
      assert.ok(heads.length >= 5, 'every column has a key of its own')
      assert.equal(grips.length, heads.length - 1, 'every column but the last can be dragged')
      assert.ok(heads.every((n) => /^[a-z_]+$/.test(String(n.getAttribute('data-column')))), 'keys are not translated labels')
      assert.doesNotMatch(grid().className, /table-fixed/, 'as designed before the first drag')
      const grip = head().querySelector('[data-column-resize]') as MemoryNode
      await surface.call(grip, 'onKeyDown', [{ key: 'ArrowRight', preventDefault() {}, currentTarget: grip }])
      assert.match(grid().className, /table-fixed/)
      // A column switched on later has no noted width: every column with a grip and none of its own takes the default one.
      assert.equal(grid().className.includes('[&_th:has([data-column-resize]):not([style])]:w-32'), true, grid().className)
      const stored = JSON.parse(window.localStorage.getItem(`bos_table_widths_${table}.v1.u7`) || '{}') as Record<string, number>
      assert.equal(Object.keys(stored).length, heads.length - 1, 'the other widths are noted as they stand')
      assert.ok(String((head().style as Record<string, unknown>).width || '').endsWith('rem'))
      console.log(`PASS ${component}`)
    } catch (error) { failed += 1; console.error(`FAIL ${component}`); console.error(error) }
    finally { await surface?.unmount() }
  }
} finally {
  await harness.close()
}
if (failed) { console.error(`${failed} check(s) failed`); process.exit(1) }
console.log('contactColumnWidths: all checks passed')
