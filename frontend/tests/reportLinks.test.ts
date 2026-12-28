// Receipts, customers and products in the report rows are links: the link never also opens the row, a person without the
// right to the other page reads plain text, and exports keep the plain values.
// Run: node tests/reportLinks.test.ts
import assert from 'node:assert/strict'
import { createHarness, type Harness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

let failed = 0
async function runTest(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

const harness: Harness = await createHarness({ observe: ['utils/csv.ts', 'components/sales/reports/ReportExportMenu.tsx'] })

const moves: string[] = []
const appWith = (allowed: boolean) => ({
  t: (key: string) => key,
  settings: {},
  user: { id: 1 },
  can: () => allowed,
  canAccessPage: () => allowed,
  navigateTo: (page: string, anchor?: string) => { moves.push(`${page} ${anchor}`) },
  getPermissions: () => ({}),
  notify() {},
})

let csvRows: Array<Record<string, unknown>> = []
let menuItems: Array<{ label: string; onSelect: () => void }> = []
const sales = [
  { id: 42, receipt_number: 'R-100', customer: 'Dara', date: '2026-12-01T02:00:00Z', status: 'completed' },
  { id: 43, receipt_number: 'R-101', customer: '', date: '2026-12-01T01:00:00Z', status: 'completed' },
  { id: 44, receipt_number: 'R-102', customer: 'Old Name', customer_id: 9, date: '2026-12-01T00:30:00Z', status: 'completed' },
  { id: 45, receipt_number: 'R-103', customer: 'Only A Name', customer_id: null, date: '2026-12-01T00:20:00Z', status: 'completed' },
]
const page = (rows: unknown[]) => async () => ({ rows, has_more: false, snapshot_max_id: 1 })
const doubles = {
  'api/reportsTransport.ts': {
    getBusinessSummarySalesPage: page(sales),
    getBusinessSummaryReturnsPage: page([{ id: 7, return_number: 'RT-1', sale_receipt_number: 'R-100', sale_id: 42, party: 'Dara', date: '2026-12-01T02:00:00Z' }]),
    getBusinessSummaryExpensesPage: page([{ id: 8, date: '2026-12-01', label: 'Courier', type: 'delivery', linked_sale_receipt_number: 'R-100', linked_sale_id: 42 }]),
    getReportGrouped: async () => ({ rows: [{ product_id: 1, product_name: 'Soap', sale_count: 1, qty: 1, line_sales_usd: 2 }] }),
  },
  'api/returnsReadTransport.ts': { getReturnsReport: async () => ({ days: [] }) },
  'api/feesTransport.ts': { getFeesReport: async () => ({ days: [] }) },
  'utils/csv.ts': { downloadCSV: (_name: string, rows: Array<Record<string, unknown>>) => { csvRows = rows } },
  'components/sales/reports/ReportExportMenu.tsx': { default: (props: { items: typeof menuItems }) => { menuItems = props.items; return null } },
}

const reportProps = (view: Record<string, unknown>, style = 'excel') => ({
  view, filters: { startDate: '', endDate: '', startTime: '', endTime: '', branchId: '', status: '', paymentMethod: '' }, search: '',
  options: { basis: 'revenue', profitMode: 'gross', granularity: 'day', compare: false, currency: 'usd' }, style,
  fmtMoney: (usd: number) => `$${usd}`, khrToUsd: (khr: number) => khr / 4000, tr: (_key: string, fallback: string) => fallback, t: (key: string) => key,
  perms: { sales: true, returns: true, fees: true, shift: true }, canExport: () => true, compact: false, onDrill() {}, onOptionsChange() {},
})

async function open(component: string, view: Record<string, unknown>, allowed = true, style = 'excel'): Promise<MountedSurface> {
  moves.length = 0
  window.sessionStorage.clear()
  return harness.mount({ component: `components/sales/reports/${component}.tsx`, app: appWith(allowed), doubles, props: reportProps(view, style) })
}

const links = (surface: MountedSurface, text: string) => surface.findAll((node) => node.tagName === 'A' && node.textContent.trim() === text)
const rowSaying = (surface: MountedSurface, text: string) => surface.find((node) => node.tagName === 'TR' && node.textContent.includes(text), `a row with ${text}`)
const folds = (surface: MountedSurface) => surface.findAll((node) => node.getAttribute('role') === 'dialog').length
const focusOf = (key: string) => JSON.parse(window.sessionStorage.getItem(key) || 'null') as Record<string, unknown> | null
const insideTag = (node: MemoryNode, tag: string) => { for (let up = node.parentNode; up; up = up.parentNode) if (up.tagName === tag) return true; return false }

const SALES = { id: 'sales', labelKey: 'sales', fallback: 'Sales', supportsTime: true }

await runTest('sales list: receipt and customer open their records and not the row', async () => {
  const surface = await open('SalesListReport', SALES)
  assert.equal(links(surface, 'R-100').length, 1)
  await surface.click(links(surface, 'R-100')[0])
  assert.deepEqual(moves, ['sales hub:sales:sales'])
  assert.deepEqual(focusOf('bos:sales:focus'), { saleId: 42, search: 'R-100' })
  assert.equal(folds(surface), 0)
  await surface.click(links(surface, 'Dara')[0])
  assert.equal(moves[1], 'contacts hub:contacts:customers')
  assert.equal(focusOf('bos:contacts:focus')?.search, 'Dara')
  assert.equal(folds(surface), 0)
  assert.equal(links(surface, 'General').length, 0)
  await surface.click(rowSaying(surface, 'R-100'))
  assert.equal(folds(surface), 1)
  assert.equal(links(surface, 'R-100').length, 2)
  assert.equal(links(surface, 'Dara').length, 2)
  await surface.unmount()
})

await runTest('sales list in receipt style: the link stands outside any button and leaves the card closed', async () => {
  const surface = await open('SalesListReport', SALES, true, 'receipt')
  const link = links(surface, 'R-100')[0]
  assert.equal(!!link, true)
  assert.equal(insideTag(link, 'BUTTON'), false)
  await surface.click(link)
  assert.equal(folds(surface), 0)
  await surface.click(links(surface, 'R-100')[0].closest('.report-segment')!)
  assert.equal(folds(surface), 1)
  await surface.unmount()
})

await runTest('without the right to open them the receipt and the customer are plain text', async () => {
  const surface = await open('SalesListReport', SALES, false)
  assert.equal(surface.findAll((node) => node.tagName === 'A').length, 0)
  assert.equal(rowSaying(surface, 'R-100').textContent.includes('Dara'), true)
  await surface.unmount()
})

await runTest('a link while a panel is open leaves no history step for the panel to take back', async () => {
  const history = window.history
  const dispatch = window.dispatchEvent
  const seen: string[] = []
  const fake = { state: { __businessOsFold: true } as Record<string, unknown> | null, pushState() {}, back() { seen.push('back') }, replaceState(state: Record<string, unknown>) { fake.state = state; seen.push('replace') } }
  const target = window as unknown as { history: unknown; dispatchEvent: unknown }
  target.history = fake
  target.dispatchEvent = (event: Event) => { seen.push(event.type); return true }
  try {
    const surface = await open('SalesListReport', SALES)
    await surface.click(links(surface, 'R-100')[0])
    assert.deepEqual(seen.filter((entry) => entry !== 'bos:entity-focus'), ['replace', 'popstate'])
    assert.equal(!!fake.state?.__businessOsFold, false)
    assert.equal(moves.length, 1)
    await surface.unmount()
  } finally { target.history = history; target.dispatchEvent = dispatch }
})

await runTest('a customer link carries the record; a name of no record is plain text; an older server without the id still links by name', async () => {
  const surface = await open('SalesListReport', SALES)
  await surface.click(links(surface, 'Old Name')[0])
  assert.deepEqual(focusOf('bos:contacts:focus'), { tab: 'customers', search: 'Old Name', customerId: 9 })
  assert.equal(links(surface, 'Only A Name').length, 0)
  assert.equal(rowSaying(surface, 'R-103').textContent.includes('Only A Name'), true)
  await surface.click(links(surface, 'Dara')[0])
  assert.deepEqual(focusOf('bos:contacts:focus'), { tab: 'customers', search: 'Dara' })
  await surface.unmount()
})

await runTest('returns: the sale receipt of each return is a link, in the row and in its panel', async () => {
  const surface = await open('ReturnsReport', { id: 'returns', labelKey: 'returns', fallback: 'Returns' })
  await surface.click(surface.button('Each return'))
  await surface.click(links(surface, 'R-100')[0])
  assert.deepEqual(moves, ['sales hub:sales:sales'])
  assert.deepEqual(focusOf('bos:sales:focus'), { search: 'R-100', saleId: 42 })
  assert.equal(folds(surface), 0)
  await surface.click(rowSaying(surface, 'RT-1'))
  assert.equal(links(surface, 'R-100').length, 2)
  await surface.unmount()
})

await runTest('expenses: the linked receipt is a link in the panel', async () => {
  const surface = await open('ExpensesReport', { id: 'expenses', labelKey: 'expenses', fallback: 'Expenses' })
  await surface.click(surface.button('Each expense'))
  await surface.click(rowSaying(surface, 'Courier'))
  await surface.click(links(surface, 'R-100')[0])
  assert.deepEqual(moves, ['sales hub:sales:sales'])
  await surface.unmount()
})

await runTest('products report: the name opens the product, and the CSV keeps the plain name', async () => {
  const surface = await open('GroupedReport', { id: 'products', labelKey: 'products', fallback: 'Products', groupedBy: 'product' })
  await surface.click(links(surface, 'Soap')[0])
  assert.deepEqual(moves, ['products hub:products:products'])
  assert.equal(focusOf('bos:dashboard:products-focus')?.search, 'Soap')
  assert.equal(folds(surface), 0)
  await surface.click(rowSaying(surface, 'Soap'))
  assert.equal(links(surface, 'Soap').length, 2)
  menuItems[0].onSelect()
  assert.equal(csvRows[0]?.Product, 'Soap')
  await surface.unmount()
})

await runTest('export preview: a product name closes the window and opens the product', async () => {
  moves.length = 0
  let closed = 0
  ;(window as unknown as { api: unknown }).api = { getSalesExport: async () => ({ summary: {}, by_product: [{ product_id: 1, product_name: 'Soap', qty_sold: 1 }] }) }
  const surface = await harness.mount({ component: 'components/sales/ExportModal.tsx', app: appWith(true), doubles, props: { onClose: () => { closed += 1 }, t: (key: string) => key, fmtUSD: (value: number) => `$${value}` } })
  await surface.click(surface.button('Preview Summary'))
  assert.equal(!!links(surface, 'Soap')[0].closest('.detail-scroll-text'), true)
  await surface.click(links(surface, 'Soap')[0])
  assert.deepEqual(moves, ['products hub:products:products'])
  assert.equal(closed, 1)
  await surface.unmount()
})

await harness.close()
if (failed) { console.error(`${failed} test(s) failed`); process.exit(1) }
