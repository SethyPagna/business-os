// The Stock Session opened before the branches are read says nothing about the branch. Once they are read, a branch that
// takes no new stock is still refused in red.
// Run: node tests/stockSessionBranchesLoading.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { reasonsDouble } from './stockReasonPick.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const rects = MemoryNode.prototype.getClientRects
MemoryNode.prototype.getClientRects = function (): unknown[] { return this.isConnected ? [{}] : [] }
const harness = await createHarness()

type Branch = { value: string; label: string }
async function open(initialMode: string, branches: Branch[], receiving: Branch[] = branches): Promise<MountedSurface> {
  localStorage.clear()
  return harness.mount({
    component: 'components/inventory/FastStockInModal.tsx',
    props: { tr: (key: string, fallback?: string) => en[key] ?? fallback ?? key, notify() {}, onClose() {}, onDone() {}, initialMode, branchOptions: branches, receivingBranchOptions: receiving, defaultBranchId: '1' },
    app: { user: { id: 3, username: 'fixture', role_code: 'admin' }, t: (key: string) => key, can: () => true, notify() {}, usdSymbol: '$', exchangeRate: 4100 },
    doubles: {
      ...reasonsDouble,
      'api/batchesTransport.ts': { getProductBatches: async () => ({ batches: [] }) },
      'api/methods.ts': { getProductFilters: async () => ({ brands: [] }), searchProducts: async () => ({ items: [], total: 0 }) },
      'api/productSearchIndex.ts': { useProductSearchIndex: () => 0 },
    },
  })
}
const refused = (float: MountedSurface): boolean => float.text().includes(en.receiving_branch_inactive)

try {
  for (const mode of ['add', 'set', 'remove']) {
    const loading = await open(mode, [])
    await loading.settle()
    assert.equal(refused(loading), false, `${mode}: nothing about the branch before the branches are read`)
    await loading.unmount()
  }
  const retired = await open('add', [{ value: '1', label: 'Old shop' }, { value: '2', label: 'Shop' }], [{ value: '2', label: 'Shop' }])
  await retired.settle()
  assert.equal(refused(retired), true, 'read, and the branch takes no new stock: said as before')
  await retired.unmount()
  console.log('PASS the branch is judged only once the branches are read')
} finally {
  await harness.close()
  MemoryNode.prototype.getClientRects = rects
}
