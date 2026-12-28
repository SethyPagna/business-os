// Stock records in the product's details (owner, 27 Dec 2026): movements and edits in one list, receipt links for people
// who may open them, each part behind its own right, and the branch choice only against a server that reads it.
//
// Run: node tests/productStockRecordsMounted.test.ts
import assert from 'node:assert/strict'
import { accessibleText, createHarness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const movement = (id: number, day: string, extra: Record<string, unknown> = {}) => ({
  id, movement_type: 'sale', signed_quantity: -1, reason: null, created_at: `${day} 03:00:00`, before_qty: 5, after_qty: 4, reference_id: 100 + id, ...extra,
})
const ledger = [
  movement(3, '2026-12-20', { reference_kind: 'sale', reference_label: '20261220-100000' }),
  movement(2, '2026-12-10', { movement_type: 'return', signed_quantity: 1, reference_kind: 'return', reference_label: 'RET-1' }),
  movement(1, '2026-12-01', { movement_type: 'add', signed_quantity: 6, reference_id: null, reason: 'Unified stock import 6dae0fc3-5448-4a22-a939-0123456789ab, row 2' }),
]
const audit = [
  { id: 1, action: 'update', user_name: 'sok', created_at: '2026-12-15 03:00:00', old_value: JSON.stringify({ selling_price_usd: 5, name: 'Old', cost_price_usd: 2 }), new_value: JSON.stringify({ selling_price_usd: 6, name: 'New', cost_price_usd: 3 }) },
  { id: 2, action: 'stock_add', user_name: 'sok', created_at: '2026-12-01 03:00:01', new_value: JSON.stringify({ quantity: 6 }) },
]
const branches = [{ id: 1, name: 'LC Store', is_active: 1 }, { id: 2, name: 'Warehouse', is_active: 1 }]

const calls: string[] = []
let oldServer = false
const doubles = {
  'api/productReadTransport.ts': {
    getProductDetailReport: async (_id: number, params: { branchIds?: string } = {}) => { calls.push(`report:${params.branchIds || ''}`); return { batches: [], suppliers: [], sales: { by_day: [] }, ...(oldServer ? {} : { batch_total: 4 }) } },
    getStockLedger: async (params: { branchIds?: string }) => { calls.push(`ledger:${params.branchIds || ''}`); return { items: ledger, total: ledger.length } },
    getProductSalesDetail: async () => ({ sales: [] }),
    getProductSupplierPurchases: async () => ({ purchases: [] }),
  },
  'api/auditLogTransport.ts': { getEntityAuditRecords: async () => { calls.push('audit'); return { items: audit, hasMore: false } } },
  'api/branchTransport.ts': { getBranches: async () => branches },
  'api/returnsReadTransport.ts': { getReturn: async (id: number) => { calls.push(`return:${id}`); return { sale_id: 55, receipt_number: '20261201-090000' } } },
}

const harness = await createHarness()
const went: string[] = []
const appFor = ({ sales = true, returns = true, costs = true } = {}) => ({
  t: (key: string) => key,
  user: costs ? { id: 1, role_code: 'admin', role_permissions: { all: true } } : { id: 2, role_permissions: { products: 'full' } },
  can: (section: string) => section === 'returns' ? returns : true,
  canAccessPage: () => sales,
  getPermissionTier: () => 'full',
  navigateTo: (page: string, anchor?: string) => { went.push(`${page} ${anchor}`) },
  notify() {},
})
const totals: number[] = []
const mount = (props: Record<string, unknown> = {}, app = appFor()): Promise<MountedSurface> => {
  calls.length = 0
  return harness.mount({
    component: 'components/products/surfaces/ProductDetailReport.tsx',
    props: { productId: 7, t: (key: string) => key, fmtUSD: (value: number) => `$${value}`, history: true, audit: true, onBatchTotal: (count: number) => { totals.push(count) }, ...props },
    app, doubles,
  })
}
const chip = (surface: MountedSurface, section: string) => surface.findAll((node) => node.getAttribute('data-product-report-chip') === section)[0]
const records = (surface: MountedSurface) => surface.findAll((node) => node.getAttribute('data-stock-record') !== null)
const links = (surface: MountedSurface) => surface.findAll((node) => node.tagName === 'A' && /Sale /.test(node.textContent))
const open = async (surface: MountedSurface) => { await surface.click(chip(surface, 'movements')) }
const rowText = (node: MemoryNode) => node.textContent.replace(/\s+/g, ' ')

try {
  const surface = await mount()
  assert.ok(chip(surface, 'movements').textContent.includes('Stock records'))
  assert.ok(!calls.includes('audit'), 'the audit trail is not read until the list is opened')
  assert.deepEqual(totals, [4], 'the received dates total reaches the details window')
  await open(surface)
  const rows = records(surface)
  const hint = () => surface.findAll((node) => node.getAttribute('data-records-hint') !== null)
  assert.equal(hint().map((node) => node.textContent).join(), 'Tap a record to view details.', 'the list says its rows open')
  assert.equal(surface.findAll((node) => node.getAttribute('role') === 'dialog' && node.getAttribute('aria-label') === 'Stock records').length, 1, 'the window is a named dialog')
  assert.deepEqual(rows.map((row) => row.getAttribute('data-stock-record')),['movement', 'edit', 'movement', 'movement'], 'one list, newest first; the stock_add entry is the movement below it')
  assert.match(rowText(rows[1]), /\$5 → \$6.*\+2.*sok/)
  assert.ok(surface.text().includes('Imported from a file') && !surface.text().includes('6dae0fc3'), 'the stored import text reads as words')
  assert.ok(surface.text().includes('Older movements are not in this list'), 'the oldest movement started from 5, not 0')
  assert.equal(links(surface).length, 1, 'the sale receipt is a link')
  await surface.click(surface.find((node) => node.getAttribute('data-open-return') !== null, 'return link'))
  assert.ok(calls.includes('return:102'))
  assert.deepEqual(went, ['sales hub:sales:sales'], 'a return opens the sale it was made from')
  assert.equal(records(surface).length, 0, 'following a link closes the list, so it does not cover the page it opened')
  await open(surface)
  assert.equal(surface.findAll((node) => node.getAttribute('aria-expanded') === 'true').length, 0, 'pressing a link does not fold a row open')
  await surface.click(surface.find((node) => node.tagName === 'BUTTON' && rowText(node).includes('$5 → $6'), 'edit row'))
  assert.ok(surface.text().includes('Old') && surface.text().includes('New'), 'every field on press')
  console.log('PASS one list of movements and edits, with receipt links')

  // The branch choice: read by the server, edits hidden under a branch.
  calls.length = 0
  await surface.click(surface.button(/Branch: /))
  await surface.click(surface.find((node) => node.getAttribute('data-branch-pick-row') === '2', 'Warehouse row'))
  await surface.settle()
  assert.ok(calls.includes('report:2') && calls.includes('ledger:2'), `both reads carry the choice: ${calls.join(' ')}`)
  assert.equal(records(surface).filter((row) => row.getAttribute('data-stock-record') === 'edit').length, 0, 'edits belong to no branch')
  assert.deepEqual(totals, [4], 'the chip keeps the total of every branch')
  await surface.unmount()
  console.log('PASS the branch choice filters the reads and hides edits')

  ledger[2] = { ...ledger[2], before_qty: 0, after_qty: 6 }
  const whole = await mount()
  await open(whole)
  assert.ok(!whole.text().includes('Older movements'), 'a history that begins at no stock says nothing')
  await whole.unmount()
  console.log('PASS the older-movements line only when the list begins in the middle')

  oldServer = true
  const old = await mount()
  await open(old)
  assert.equal(old.findAll((node) => node.getAttribute('data-branch-pick') !== null).length, 0, 'a server that ignores branchIds gets no choice')
  await old.unmount()
  oldServer = false
  console.log('PASS no branch choice against the old server')

  const plain = await mount({}, appFor({ sales: false }))
  await open(plain)
  assert.equal(links(plain).length, 0)
  assert.equal(plain.findAll((node) => node.getAttribute('data-open-return') !== null).length, 0)
  assert.ok(plain.text().includes('20261220-100000') && plain.text().includes('RET-1'), 'the receipts read as plain text')
  await plain.unmount()
  const noReturns = await mount({}, appFor({ returns: false }))
  await open(noReturns)
  assert.equal(noReturns.findAll((node) => node.getAttribute('data-open-return') !== null).length, 0)
  assert.equal(links(noReturns).length, 1)
  await noReturns.unmount()
  console.log('PASS links only for people who may open them')

  const movementsOnly = await mount({ audit: false })
  await open(movementsOnly)
  assert.ok(!calls.includes('audit'))
  assert.equal(records(movementsOnly).length, 3)
  await movementsOnly.unmount()
  const editsOnly = await mount({ history: false })
  assert.equal(chip(editsOnly, 'sales'), undefined)
  await open(editsOnly)
  assert.deepEqual(calls, ['audit'], 'no history read without the right')
  assert.equal(records(editsOnly).length, 2, 'without movements the stock entry is the only record of it')
  await editsOnly.unmount()
  const saved = ledger.splice(0, ledger.length)
  const nothing = await mount({ audit: false })
  await open(nothing)
  assert.equal(nothing.findAll((node) => node.getAttribute('data-records-hint') !== null).length, 0, 'no rows, no hint')
  await nothing.unmount()
  ledger.push(...saved)
  const neither = await mount({ history: false, audit: false })
  assert.equal(chip(neither, 'movements'), undefined, 'no chip without a right')
  assert.equal(accessibleText(neither.body), '')
  await neither.unmount()
  console.log('PASS each part behind its own right')

  const noCost = await mount({}, appFor({ costs: false }))
  await open(noCost)
  await noCost.click(noCost.find((node) => node.tagName === 'BUTTON' && rowText(node).includes('$5 → $6'), 'edit row'))
  assert.ok(!noCost.text().includes('$3') && !noCost.text().includes('Cost Price'), 'no cost for a person without the cost right')
  await noCost.unmount()
  console.log('PASS cost lines only for people who may see cost')
} finally {
  await harness.close()
}
