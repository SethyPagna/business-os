// Manage Received Dates over several branches (owner, 27 Dec 2026): each date once with the branches' figures, the latest
// three with stock in view, the dates without stock behind one row, one quantity per save for one named branch, and the
// same window against a server from before (branch by branch).
//
// Run: node tests/receivedDatesMounted.test.ts
import assert from 'node:assert/strict'
import { accessibleText, createHarness, type MountedSurface } from './mountedComponentHarness.ts'

const date = (id: number, month: number, quantities: number[]) => ({
  id, lot_code: null, batch_number: id, received_at: `2026-${String(month).padStart(2, '0')}-01 03:00:00`, expiry_date: null, notes: null, is_active: 1,
  quantity: quantities[0] + quantities[1], updated_at: 'u',
  branches: [{ branch_id: 1, branch_name: 'LC Store', quantity: quantities[0] }, { branch_id: 2, branch_name: 'Warehouse', quantity: quantities[1] }],
})
const dates = [date(1, 1, [1, 0]), date(2, 2, [0, 0]), date(3, 3, [3, 5]), date(4, 4, [2, 0]), date(5, 5, [0, 4]), date(6, 6, [0, 0])]

const calls: unknown[][] = []
let oldServer = false
const doubles = {
  'api/batchesTransport.ts': {
    getProductBatches: async (_product: number, branchId: string) => {
      calls.push(['one', String(branchId)])
      return { batches: dates.map(({ branches, ...lot }) => ({ ...lot, quantity: branches[Number(branchId) - 1].quantity })) }
    },
    getProductBatchesForBranches: async (_product: number, ids: number[]) => {
      calls.push(['many', ids.join(',')])
      if (oldServer) throw Object.assign(new Error('productId and branchId are required'), { status: 400 })
      return { batches: dates }
    },
    updateBatch: async () => ({ success: true }),
    updateBatchBranchQuantity: async (id: number, branchId: string, quantity: number, expected: number) => { calls.push(['set', id, branchId, quantity, expected]); return { success: true } },
  },
}
const harness = await createHarness()
const tr = (_key: string, fallback = '') => fallback
const mount = (): Promise<MountedSurface> => {
  calls.length = 0
  return harness.mount({
    component: 'components/inventory/ManageBatchesModal.tsx',
    props: {
      product: { id: 7, name: 'Synthetic serum', unit: 'pcs' }, branchSelectOptions: [{ value: '1', label: 'LC Store' }, { value: '2', label: 'Warehouse' }], defaultBranchId: '1',
      canEditBatches: true, notify() {}, onClose() {}, onChanged() {}, t: (key: string) => key, tr,
    },
    app: { t: (key: string) => key, user: { id: 1, role_code: 'admin', role_permissions: { all: true } }, notify() {} },
    doubles,
  })
}
const shown = (surface: MountedSurface) => surface.findAll((node) => node.getAttribute('data-received-date') !== null).map((node) => Number(node.getAttribute('data-received-date')))
const fold = (surface: MountedSurface, name: string) => surface.find((node) => node.getAttribute(name) !== null, name)

try {
  for (const server of ['new', 'old']) {
    oldServer = server === 'old'
    const surface = await mount()
    assert.deepEqual(shown(surface), [5, 4, 3], `${server}: the latest three holding stock`)
    assert.ok(accessibleText(fold(surface, 'data-received-more')).includes('Show 1 more'))
    assert.ok(accessibleText(fold(surface, 'data-received-empty')).includes('No Stock (2)'))
    assert.ok(surface.text().includes('LC Store 3 · Warehouse 5'), `${server}: the branches' figures on the date's line`)
    assert.ok(surface.text().includes('8 pcs'), 'with the total')
    assert.deepEqual(calls[0], ['many', ''], 'all branches are asked for without ids')
    if (oldServer) assert.deepEqual(calls.slice(1), [['one', '1'], ['one', '2']], 'the old server is read branch by branch')
    await surface.click(fold(surface, 'data-received-more'))
    await surface.click(fold(surface, 'data-received-empty'))
    assert.deepEqual(shown(surface), [5, 4, 3, 1, 6, 2])
    await surface.unmount()
    console.log(`PASS ${server} server: three in view, the rest behind their rows`)
  }
  oldServer = false

  const surface = await mount()
  const card = fold(surface, 'data-received-date')
  await surface.click(surface.button(/^edit$/, card))
  const input = surface.find((node) => node.tagName === 'INPUT' && node.getAttribute('type') === 'number', 'quantity')
  assert.equal(String((input as unknown as { value: unknown }).value), '0', 'date 5 holds none at the default branch, which is the one offered')
  await surface.type(input, '2')
  await surface.click(surface.button(/^save$|^Save$/))
  await surface.click(surface.button(/^Save$/))
  assert.deepEqual(calls.filter((entry) => entry[0] === 'set'), [['set', 5, '1', 2, 0]], 'one quantity, one branch, checked against what that branch holds')
  await surface.unmount()
  console.log('PASS a save sets one branch')

  const chosen = await mount()
  await chosen.click(chosen.button(/Branch: /))
  await chosen.click(chosen.find((node) => node.getAttribute('data-branch-pick-row') === '2', 'Warehouse'))
  await chosen.settle()
  assert.deepEqual(calls.at(-1), ['one', '2'], 'one branch is read the way every server answers it')
  assert.deepEqual(shown(chosen), [5, 3], 'only the dates holding stock there')
  assert.ok(!chosen.text().includes('LC Store 3'), 'one branch needs no split')
  await chosen.click(chosen.button(/^edit$/, fold(chosen, 'data-received-date')))
  assert.equal(chosen.findAll((node) => node.getAttribute('data-quantity-branch') !== null).map((node) => node.textContent).join(), 'Warehouse', 'the quantity names its branch')
  await chosen.unmount()
  console.log('PASS one chosen branch')
} finally {
  await harness.close()
}
