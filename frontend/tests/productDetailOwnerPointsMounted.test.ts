// The owner's points on the product's details (27 Dec 2026): the Received dates chip with one date, even when it holds no
// stock, and the branch choice on Inventory's Stock records.
//
// Run: node tests/productDetailOwnerPointsMounted.test.ts
import assert from 'node:assert/strict'
import { createHarness } from './mountedComponentHarness.ts'

const asked: string[] = []
const doubles = {
  'api/productReadTransport.ts': {
    getProductDetailReport: async () => ({ batches: [], suppliers: [], sales: { by_day: [] }, batch_total: 1 }),
    getStockLedger: async (params: { branchIds?: string }) => { asked.push(params.branchIds || ''); return { items: [], total: 0 } },
    getProductSalesDetail: async () => ({ sales: [] }),
    getProductSupplierPurchases: async () => ({ purchases: [] }),
  },
  'api/branchTransport.ts': { getBranches: async () => [{ id: 1, name: 'LC Store', is_active: 1 }, { id: 2, name: 'Warehouse', is_active: 1 }] },
}
const app = { t: (key: string) => key, user: { id: 1, role_code: 'admin', role_permissions: { all: true } }, can: () => true, getPermissionTier: () => 'full', settings: {}, notify() {} }
const harness = await createHarness()

try {
  const details = await harness.mount({
    component: 'components/products/surfaces/ProductDetailModal.tsx',
    props: { p: { id: 41, name: 'Synthetic serum', unit: 'pcs', stock_quantity: 0, batch_count: 0 }, fmtUSD: (value: unknown) => `$${value}`, fmtKHR: (value: unknown) => `${value}`, onClose: () => {}, onManageBatches: () => {} },
    app, doubles,
  })
  await details.settle()
  const row = details.find((node) => node.getAttribute('data-detail-links-row') !== null, 'links row')
  assert.match(row.textContent, /Received dates|batches|received_dates/i, `the chip is there with one date and no stock: ${row.textContent}`)
  assert.match(row.textContent, /\(1\)/, 'and it says how many')
  await details.unmount()
  console.log('PASS the Received dates chip with one received date that holds no stock')

  const float = await harness.mount({
    component: 'components/products/surfaces/ProductDetailStockRecords.tsx',
    props: { productId: 41, subject: 'Synthetic serum', onClose: () => {}, t: (key: string) => key, fmtUSD: (value: unknown) => `$${value}`, fmtKHR: (value: unknown) => `${value}`, canViewCosts: true },
    app, doubles,
  })
  await float.settle()
  asked.length = 0
  await float.click(float.button(/Branch: /))
  await float.click(float.find((node) => node.getAttribute('data-branch-pick-row') === '2', 'Warehouse'))
  await float.settle()
  assert.ok(asked.includes('2'), `the list is read for the chosen branch: ${asked.join('|')}`)
  await float.unmount()
  console.log('PASS Inventory\'s Stock records offers the branch choice')

  // A redraw between the finger going down and the click must leave the same link under it, or the tap is lost.
  const windowProps = {
    p: { id: 41, name: 'Synthetic serum', supplier: 'Synthetic supplier', description: 'Synthetic words', unit: 'pcs', stock_quantity: 3, batch_count: 1, branch_stock: [{ branch_id: 1, branch_name: 'LC Store', quantity: 1 }, { branch_id: 2, branch_name: 'Warehouse', quantity: 2 }] },
    fmtUSD: (value: unknown) => `$${value}`, fmtKHR: (value: unknown) => `${value}`, onClose: () => {}, onManageBatches: () => {}, navigateTo: () => {},
  }
  const open = await harness.mount({ component: 'components/products/surfaces/ProductDetailModal.tsx', props: windowProps, app, doubles })
  await open.settle()
  const links = () => ({
    records: open.find((node) => node.getAttribute('data-product-report-chip') === 'movements', 'Stock records'),
    sales: open.find((node) => node.getAttribute('data-product-report-chip') === 'sales', 'Sales'),
    suppliers: open.find((node) => node.getAttribute('data-product-report-chip') === 'suppliers', 'Suppliers'),
    received: open.button(/Received dates|batches|received_dates/i),
    supplier: open.find((node) => node.tagName === 'A' && node.textContent === 'Synthetic supplier', 'the supplier link'),
    branch: open.find((node) => node.tagName === 'A' && node.textContent === 'Warehouse', 'the branch link'),
    unit: open.find((node) => node.tagName === 'A' && node.textContent === 'pcs', 'the unit link'),
    description: open.button(/Synthetic words/),
  })
  const pressed = links()
  await open.render({ ...windowProps, p: { ...windowProps.p } })
  await open.settle()
  const released = links()
  const rebuilt = (Object.keys(pressed) as (keyof typeof pressed)[]).filter((name) => pressed[name] !== released[name])
  assert.deepEqual(rebuilt, [], `rebuilt by the redraw: ${rebuilt.join(', ')}`)
  await open.unmount()
  console.log('PASS a redraw of the details window keeps every link the same button')

  // The card says the received day once: the heading is the link. Every row's arrow stands outside the scrolling part.
  const lots = await harness.mount({
    component: 'components/inventory/ManageBatchesModal.tsx',
    props: { product: { id: 41, name: 'Synthetic serum', unit: 'pcs' }, branchSelectOptions: [{ value: '1', label: 'LC Store' }], defaultBranchId: '1', canEditBatches: true, onClose() {}, onChanged() {}, notify() {}, t: (key: string) => key, tr: (_key: string, fallback: string) => fallback },
    app,
    doubles: { 'api/batchesTransport.ts': { getProductBatches: async () => ({ batches: [{ id: 7, received_at: '2026-12-05 03:00:00', expiry_date: null, is_active: 1, quantity: 1, updated_at: 'u' }] }) } },
  })
  await lots.settle()
  const card = lots.find((node) => node.getAttribute('data-received-date') === '7', 'the card')
  assert.equal(card.textContent.split('05/12/2026').length - 1, 1, `one date per card: ${card.textContent}`)
  assert.ok(lots.find((node) => node.getAttribute('data-received-day') !== null, 'the heading link').textContent.includes('05/12/2026 ›'))
  await lots.unmount()
  console.log('PASS a received-date card says its date once')
} finally {
  await harness.close()
}
