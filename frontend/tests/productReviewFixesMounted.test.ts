// The review of the product page (28 Dec 2026): under a branch choice the figures are the row's own branch, Inventory's
// window holds the movements too, "Load more" survives a sale made meanwhile, the title count says "+" until every page
// is in, and a link closes the window above the page it opens.
//
// Run: node tests/productReviewFixesMounted.test.ts
import assert from 'node:assert/strict'
import { createHarness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const row = (id: number, extra: Record<string, unknown> = {}) => ({
  id, movement_type: 'sale', signed_quantity: -1, reason: null, reference_id: 100 + id, reference_kind: 'sale', reference_label: `R-${id}`,
  created_at: `2026-12-01 03:${String(Math.floor(id / 60)).padStart(2, '0')}:${String(id % 60).padStart(2, '0')}`,
  before_qty: 23, after_qty: 22, branch_id: 2, branch_name: 'Warehouse', user_name: 'sok', ...extra,
})
let ledger: ReturnType<typeof row>[] = []
const asked: number[] = []
const doubles = {
  'api/productReadTransport.ts': {
    getStockLedger: async (params: { page: number; pageSize: number; branchIds?: string }) => {
      asked.push(params.page)
      const start = (params.page - 1) * params.pageSize
      // The server's own-branch figures come only under a branch choice.
      const items = ledger.slice(start, start + params.pageSize).map((item) => params.branchIds ? item : { ...item, branch_before_qty: undefined })
      return { items, total: ledger.length }
    },
  },
  'api/auditLogTransport.ts': { getEntityAuditRecords: async () => ({ items: [], hasMore: false }) },
  'api/branchTransport.ts': { getBranches: async () => [{ id: 1, name: 'LC Store', is_active: 1 }, { id: 2, name: 'Warehouse', is_active: 1 }, { id: 3, name: 'Kiosk', is_active: 1 }] },
}
const went: string[] = []
let left = 0
const app = { t: (key: string) => key, user: { id: 1, role_code: 'admin', role_permissions: { all: true } }, can: () => true, canAccessPage: () => true, getPermissionTier: () => 'full', settings: {}, notify() {}, navigateTo: (page: string) => { went.push(page) } }
const harness = await createHarness()
const open = async (): Promise<MountedSurface> => {
  const surface = await harness.mount({
    component: 'components/products/surfaces/ProductDetailStockRecords.tsx',
    props: { productId: 41, onClose() {}, onLeave() { left += 1 }, t: (key: string) => key, fmtUSD: (value: unknown) => `$${value}`, fmtKHR: (value: unknown) => `${value}`, canViewCosts: true },
    app, doubles,
  })
  await surface.settle()
  return surface
}
const rows = (surface: MountedSurface) => surface.findAll((node) => node.getAttribute('data-stock-record') === 'movement')
const part = (node: MemoryNode, name: string): string => {
  const walk = (current: MemoryNode): string | null => {
    if (current.getAttribute?.(name) !== null && current.getAttribute?.(name) !== undefined) return current.textContent
    for (const child of (current.childNodes || []) as MemoryNode[]) { const found = walk(child); if (found !== null) return found }
    return null
  }
  return walk(node) ?? ''
}
const pick = async (surface: MountedSurface, id: string) => {
  if (!surface.findAll((node) => node.getAttribute('data-branch-pick-row') !== null).length) await surface.click(surface.button(/Branch: /))
  await surface.click(surface.find((node) => node.getAttribute('data-branch-pick-row') === id, `branch ${id}`))
  await surface.settle()
}

// Each case runs on its own, so one failure does not hide the next.
const failed: string[] = []
const check = async (name: string, run: () => Promise<void>) => {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed.push(name); console.error(`FAIL ${name}: ${(error as Error).message.split('\n')[0]}`) }
}

try {
  await check('each row shows its own branch, and a sale link leaves the windows', async () => {
  ledger = [row(2, { branch_before_qty: 12, branch_after_qty: 11 }), row(1, { branch_before_qty: null, branch_after_qty: null })]
  const branch = await open()
  assert.ok(rows(branch)[0].textContent.includes('23→22'), 'all branches: the total')
  await pick(branch, '2')
  assert.ok(rows(branch)[0].textContent.includes('12→11'), `one branch: its own figures, not the total: ${rows(branch)[0].textContent}`)
  assert.ok(!rows(branch)[1].textContent.includes('→'), `no branch figure: none, never the total: ${rows(branch)[1].textContent}`)
  assert.equal(part(rows(branch)[0], 'data-record-branch'), '')
  await pick(branch, '1')
  assert.equal(part(rows(branch)[0], 'data-record-branch'), 'Warehouse', 'several branches: the row names its own')
  await branch.click(rows(branch)[0].childNodes ? branch.find((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'Details', 'details') : rows(branch)[0])
  assert.match(branch.text(), /12 → 11.*Warehouse.*sok/)
  await branch.click(branch.find((node) => node.tagName === 'A' && node.textContent.includes('R-2'), 'sale link'))
  assert.deepEqual(went, ['sales'])
  assert.equal(left, 1, 'the windows are told to close')
  await branch.unmount()
  })
  await check('Load more recovers, and the count is exact once all pages are in', async () => {
  ledger = Array.from({ length: 72 }, (_, index) => row(72 - index))
  const long = await open()
  assert.match(long.text(), /Stock records[^()]*\(72\+\)/, 'not every page is in: at least this many')
  const more = () => long.findAll((node) => node.tagName === 'BUTTON' && /Load more/.test(node.textContent))[0]
  // A sale made while the list is open moves every row down by one.
  ledger = [row(73), ...ledger]
  for (let press = 0; press < 3 && more(); press += 1) { await long.click(more()); await long.settle() }
  assert.equal(rows(long).length, 73, `every row, the new one too; pages asked: ${asked.join(',')}`)
  assert.equal(more(), undefined)
  assert.match(long.text(), /\(73\)/)
  await long.unmount()
  })
  await check('Inventory\'s window holds the movements', async () => {
  // Inventory's live window draws Products' details with the report off.
  ledger = [row(1)]
  asked.length = 0
  const inventory = await harness.mount({
    component: 'components/products/surfaces/ProductDetailModal.tsx',
    props: { p: { id: 41, name: 'Synthetic serum', unit: 'pcs', stock_quantity: 3 }, report: false, fmtUSD: (value: unknown) => `$${value}`, fmtKHR: (value: unknown) => `${value}`, onClose() {} },
    app, doubles,
  })
  await inventory.settle()
  assert.deepEqual(asked, [], 'opening the product reads nothing')
  await inventory.click(inventory.find((node) => node.getAttribute('data-product-stock-records') !== null, 'Stock records'))
  await inventory.settle()
  assert.equal(rows(inventory).length, 1, `the movements are there: ${inventory.text()}`)
  assert.ok(inventory.findAll((node) => node.getAttribute('data-branch-pick') !== null).length, 'with the branch choice')
  await inventory.unmount()
  const blind = await harness.mount({
    component: 'components/products/surfaces/ProductDetailModal.tsx',
    props: { p: { id: 41, name: 'Synthetic serum' }, visible: { stock: false }, report: false, fmtUSD: (value: unknown) => `$${value}`, fmtKHR: (value: unknown) => `${value}`, onClose() {} },
    app, doubles,
  })
  await blind.settle()
  assert.equal(blind.findAll((node) => node.getAttribute('data-product-stock-records') !== null).length, 0, 'no stock figures for a viewer shown no stock')
  await blind.unmount()
  })
  await check('a sale link in the Sales part closes the windows', async () => {
  let closed = 0
  went.length = 0
  const report = await harness.mount({
    component: 'components/products/surfaces/ProductDetailReport.tsx',
    props: { productId: 41, t: (key: string) => key, fmtUSD: (value: unknown) => `$${value}`, history: true, onLeave() { closed += 1 } },
    app,
    doubles: { ...doubles, 'api/productReadTransport.ts': { ...doubles['api/productReadTransport.ts'],
      getProductDetailReport: async () => ({ batch_total: 0, batches: [], suppliers: [], sales: { by_day: [{ period: '2026-12-01', qty: 1, revenue_usd: 2, sale_count: 1 }] } }),
      getProductSalesDetail: async () => ({ sales: [{ id: 9, receipt_number: 'R-9', created_at: '2026-12-01 03:00:00', qty: 1, revenue_usd: 2 }] }) } },
  })
  await report.settle()
  await report.click(report.find((node) => node.getAttribute('data-product-report-chip') === 'sales', 'Sales'))
  await report.click(report.find((node) => node.tagName === 'BUTTON' && node.textContent.includes('×1'), 'the day'))
  await report.click(report.find((node) => node.tagName === 'A' && node.textContent.includes('R-9'), 'the sale'))
  assert.deepEqual([went, closed], [['sales'], 1], 'the Sales part closes the windows too')
  assert.ok(!report.text().includes('R-9'), 'and its own window')
  await report.unmount()
  })
  await check('the list shows a change made since it was read, and an undo row says what it undid without a number', async () => {
  ledger = [row(5, { movement_type: 'remove', reference_id: null, reference_kind: null, reason: 'Damaged' })]
  const details = await harness.mount({
    component: 'components/products/surfaces/ProductDetailReport.tsx',
    props: { productId: 41, t: (key: string) => key, fmtUSD: (value: unknown) => `$${value}`, history: true },
    app,
    doubles: { ...doubles, 'api/productReadTransport.ts': { ...doubles['api/productReadTransport.ts'], getProductDetailReport: async () => ({ batch_total: 0, batches: [], suppliers: [], sales: { by_day: [] } }) } },
  })
  await details.settle()
  // The change: the removal is undone while the details stand open.
  ledger = [row(6, { movement_type: 'add', signed_quantity: 1, reference_id: 'revert:5', reference_kind: null, reverts_movement_id: 5, reason: 'Revert of #5: Damaged' }), ...ledger]
  await details.click(details.find((node) => node.getAttribute('data-product-report-chip') === 'movements', 'Stock records'))
  await details.settle()
  assert.equal(rows(details).length, 2, `the new record is there: ${details.text()}`)
  const undo = rows(details)[0].textContent
  // The test's translator answers with the key, so the type word reads as its pack key.
  assert.ok(undo.includes('Undo of: remove_stock') &&undo.includes('Damaged') && !undo.includes('#'), undo)
  await details.unmount()
  })
  assert.deepEqual(failed, [])
} finally {
  await harness.close()
}
