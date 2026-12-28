// Manage Received Dates over several branches (owner, 27 Dec 2026): each date once with the branches' figures, the latest
// three with stock in view, the dates without stock behind one row, Set in the stock window at one named branch, and the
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
  },
  // The stock window a quantity is set in: which date, at which branch, with what on hand there.
  'components/inventory/FastStockInModal.tsx': { default: (props: Record<string, any>) => {
    const [row] = props.initialProduct.branch_stock
    const entry = [props.initialBatchId, props.defaultBranchId, props.branchOptions.map((option: { label: string }) => option.label).join(), row.quantity]
    if (props.lockMode === 'set' && String(row.branch_id) === props.defaultBranchId && !opened.some((other) => String(other) === String(entry))) opened.push(entry)
    return null
  } },
}
const opened: unknown[][] = []
const harness = await createHarness({ observe: ['components/inventory/FastStockInModal.tsx'] })
const tr = (_key: string, fallback = '') => fallback
const mount = (): Promise<MountedSurface> => {
  calls.length = opened.length = 0
  return harness.mount({
    component: 'components/inventory/ManageBatchesModal.tsx',
    props: {
      product: { id: 7, name: 'Synthetic serum', unit: 'pcs', branch_stock: [{ branch_id: 1, quantity: 20 }, { branch_id: 2, quantity: 30 }] }, branchSelectOptions: [{ value: '1', label: 'LC Store' }, { value: '2', label: 'Warehouse' }], defaultBranchId: '1',
      canEditBatches: true, notify() {}, onClose() {}, onChanged() {}, t: (key: string) => key, tr,
    },
    app: { t: (key: string) => key, user: { id: 1, role_code: 'admin', role_permissions: { all: true } }, notify() {} },
    doubles,
  })
}
const set = async (surface: MountedSurface, id: number) => {
  await surface.click(surface.button('Set Set stock', surface.find((node) => node.getAttribute('data-received-date') === String(id), `date ${id}`)))
  await surface.settle()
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
  // Review of 28 Dec: the default branch was offered although date 5 is held only in Warehouse, so a counted figure added new stock there.
  await set(surface, 5)
  assert.deepEqual(opened, [[5, '2', 'Warehouse', 30]], 'date 5 is held only in Warehouse: the stock window opens there, with that branch\'s stock')
  await surface.unmount()
  console.log('PASS Set opens at the branch holding the date')

  // Held in several branches: nothing is preselected and no window opens before a branch is picked.
  const several = await mount()
  await set(several, 3)
  assert.deepEqual(opened, [], 'no branch picked, no window')
  const choices = () => several.findAll((node) => node.tagName === 'BUTTON' && /^(LC Store|Warehouse) \d+$/.test(node.textContent))
  await several.waitFor(() => choices().length === 2, 'the branches')
  assert.deepEqual(choices().map((node) => node.textContent), ['LC Store 3', 'Warehouse 5'], 'each with what it holds of this date')
  await several.click(choices()[1], { until: () => opened.length > 0 })
  assert.deepEqual(opened, [[3, '2', 'Warehouse', 30]])
  await several.unmount()
  console.log('PASS a date held in several branches asks which')

  // Held nowhere: the default branch.
  const none = await mount()
  await none.click(fold(none, 'data-received-empty'))
  await set(none, 2)
  assert.deepEqual(opened, [[2, '1', 'LC Store', 20]])
  await none.unmount()
  console.log('PASS a date held nowhere starts at the default branch')

  const chosen = await mount()
  await chosen.click(chosen.button(/Branch: /))
  await chosen.click(chosen.find((node) => node.getAttribute('data-branch-pick-row') === '2', 'Warehouse'))
  await chosen.settle()
  assert.deepEqual(calls.at(-1), ['one', '2'], 'one branch is read the way every server answers it')
  assert.deepEqual(shown(chosen), [5, 3], 'only the dates holding stock there')
  assert.ok(!chosen.text().includes('LC Store 3'), 'one branch needs no split')
  await set(chosen, 3)
  assert.deepEqual(opened, [[3, '2', 'Warehouse', 30]], 'the branch chosen in the filter, also for a date held in both')
  await chosen.unmount()
  console.log('PASS one chosen branch')
} finally {
  await harness.close()
}
