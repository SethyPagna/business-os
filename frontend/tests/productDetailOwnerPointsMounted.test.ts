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
} finally {
  await harness.close()
}
