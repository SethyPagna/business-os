// Manage Received Dates over several branches (owner, 27 Dec 2026): each date once with the branches' figures, the latest
// three with stock in view, the dates without stock behind one row, one quantity per save for one named branch, and the
// same window against a server from before (branch by branch). A lower quantity asks Reason and Note right under it, a
// higher one the Note (owner, A263 and A274).
//
// Run: node tests/receivedDatesMounted.test.ts
import assert from 'node:assert/strict'
import { accessibleText, createHarness, type MountedSurface } from './mountedComponentHarness.ts'
import { chooseReason, reasonsDouble } from './stockReasonPick.ts'

const date = (id: number, month: number, quantities: number[]) => ({
  id, lot_code: null, batch_number: id, received_at: `2026-${String(month).padStart(2, '0')}-01 03:00:00`, expiry_date: null, notes: null, is_active: 1,
  quantity: quantities[0] + quantities[1], updated_at: 'u',
  branches: [{ branch_id: 1, branch_name: 'LC Store', quantity: quantities[0] }, { branch_id: 2, branch_name: 'Warehouse', quantity: quantities[1] }],
})
const dates = [date(1, 1, [1, 0]), date(2, 2, [0, 0]), date(3, 3, [3, 5]), date(4, 4, [2, 0]), date(5, 5, [0, 4]), date(6, 6, [0, 0])]

const calls: unknown[][] = []
let oldServer = false
let detailsSaved = 0
let refuse: (() => Error) | null = null
const doubles = {
  ...reasonsDouble,
  'api/batchesTransport.ts': {
    getProductBatches: async (_product: number, branchId: string) => {
      calls.push(['one', String(branchId)])
      return { batches: dates.map(({ branches, ...lot }) => ({ ...lot, updated_at: `u${detailsSaved}`, quantity: branches[Number(branchId) - 1].quantity })) }
    },
    getProductBatchesForBranches: async (_product: number, ids: number[]) => {
      calls.push(['many', ids.join(',')])
      if (oldServer) throw Object.assign(new Error('productId and branchId are required'), { status: 400 })
      return { batches: dates.map((lot) => ({ ...lot, updated_at: `u${detailsSaved}` })) }
    },
    // As the server does it: an edit made on an older reading of the date is refused.
    updateBatch: async (id: number, patch: { expectedUpdatedAt?: string }) => {
      if (patch.expectedUpdatedAt !== `u${detailsSaved}`) throw Object.assign(new Error('Changed since'), { code: 'write_conflict', status: 409 })
      detailsSaved += 1; calls.push(['details', id]); return { success: true }
    },
    updateBatchBranchQuantity: async (id: number, branchId: string, quantity: number, expected: number, words: Record<string, unknown>) => {
      calls.push(['set', id, branchId, quantity, expected, words])
      if (refuse) { const error = refuse(); refuse = null; throw error }
      return { success: true, after: { branchQuantity: 77 } }
    },
  },
}
const harness = await createHarness()
const tr = (_key: string, fallback = '') => fallback
const mount = (product: Record<string, unknown> = {}): Promise<MountedSurface> => {
  calls.length = 0
  return harness.mount({
    component: 'components/inventory/ManageBatchesModal.tsx',
    props: {
      product: { id: 7, name: 'Synthetic serum', unit: 'pcs', ...product }, branchSelectOptions: [{ value: '1', label: 'LC Store' }, { value: '2', label: 'Warehouse' }], defaultBranchId: '1',
      canEditBatches: true, notify() {}, onClose() {}, onChanged() {}, t: (key: string) => key, tr,
    },
    app: { t: (key: string) => key, user: { id: 1, role_code: 'admin', role_permissions: { all: true } }, notify() {} },
    doubles,
  })
}
const valueOf = (node: unknown) => String((node as { value: unknown }).value)
const setCalls = () => calls.filter((entry) => entry[0] === 'set')
const quantity = (surface: MountedSurface) => surface.find((node) => node.tagName === 'INPUT' && node.getAttribute('type') === 'number', 'quantity')
const asks = (surface: MountedSurface) => surface.findAll((node) => node.getAttribute('data-stock-kind-note') !== null).map((node) => node.getAttribute('data-stock-kind-note')).join()
const noteBox = (surface: MountedSurface) => surface.find((node) => node.getAttribute('placeholder') === 'What happened?', 'the note')
const pressSave = (surface: MountedSurface) => surface.click(surface.button(/^save$|^Save$/))
const confirm = async (surface: MountedSurface) => { await surface.click(surface.button(/^Save$/)); await surface.settle() }
const card = (surface: MountedSurface, id: number) => surface.find((node) => node.getAttribute('data-received-date') === String(id), `date ${id}`)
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
  await surface.click(surface.button(/^edit$/, card(surface, 5)))
  // Review of 28 Dec: the default branch was offered although date 5 is held only in Warehouse, so a counted figure added new stock there.
  assert.equal(valueOf(quantity(surface)), '4', 'date 5 is held only in Warehouse, so the box opens for Warehouse with its 4')
  assert.equal(asks(surface), '', 'nothing is asked while the quantity is what it was')
  await surface.type(quantity(surface), '3')
  assert.equal(asks(surface), 'reason-note', 'lower: Reason and Note open under it')
  await pressSave(surface)
  assert.ok(surface.text().includes('Choose a reason.') && surface.text().includes('Write a note.'), 'Save says what is missing, at the fields')
  assert.deepEqual(calls.filter((entry) => entry[0] !== 'many'), [], 'nothing went out and no question was asked')
  await chooseReason(surface, 'Missing')
  await surface.type(noteBox(surface), 'One missing')
  await pressSave(surface)
  await confirm(surface)
  assert.deepEqual(setCalls(), [['set', 5, '2', 3, 4, { reason: 'One missing', stock_reason: 'Missing' }]], 'one quantity, for the branch that holds the date, with its words')
  await surface.unmount()
  console.log('PASS a lower quantity asks Reason and Note under it and sets the branch holding the date')

  // The dates hold more than the branch: the question names the branch's old and new figure and what the other dates hold. A branch in step with its dates: only the date.
  const held = dates.reduce((sum, date) => sum + date.branches[0].quantity, 0)
  for (const [branch, over] of [[1, true], [held, false]] as const) {
    const window = await mount({ branch_stock: [{ branch_id: 1, quantity: branch }] })
    const lower = async (from: number, to: number) => {
      await window.click(window.button(/^edit$/, card(window, 4)))
      assert.equal(valueOf(quantity(window)), String(from)); await window.type(quantity(window), String(to))
      await chooseReason(window, 'Missing'); await window.type(noteBox(window), 'Counted'); await pressSave(window)
    }
    await lower(2, 1)
    assert.equal(window.text().includes(`Branch Stock${branch} → ${held - 1}`), over, window.text().slice(-400))
    assert.equal(window.text().includes(`Other dates hold ${held - 2}`), over); assert.equal(window.text().includes('The branch follows its dates.'), over)
    await confirm(window)
    // The branch's own figure from the answer, not the list's row from before: 77 is more than the dates hold.
    await lower(2, 1)
    assert.ok(!window.text().includes('The branch follows its dates.'))
    await window.unmount()
  }
  console.log('PASS dates over the branch: both numbers are said before saving')

  // Higher: only the note. A reason chosen on the way there does not go along.
  const raised = await mount()
  await raised.click(raised.button(/^edit$/, card(raised, 4)))
  await raised.type(quantity(raised), '1')
  await chooseReason(raised, 'Broken')
  await raised.type(quantity(raised), '12')
  assert.equal(asks(raised), 'note')
  await raised.type(noteBox(raised), 'Found behind the shelf')
  await pressSave(raised)
  await confirm(raised)
  assert.deepEqual(setCalls(), [['set', 4, '1', 12, 2, { reason: 'Found behind the shelf' }]])
  await raised.unmount()
  console.log('PASS a higher quantity asks only the Note')

  // The server knows a newer figure and asks more than the page: everything typed stays, the field opens, and the next Save goes through.
  const refused = await mount()
  await refused.click(refused.button(/^edit$/, card(refused, 4)))
  await refused.type(quantity(refused), '3')
  await refused.type(noteBox(refused), 'Counted again')
  refuse = () => Object.assign(new Error('Choose a reason.'), { code: 'stock_reason_required', status: 400 })
  await pressSave(refused)
  await confirm(refused)
  assert.equal(asks(refused), 'reason-note', 'the server asked for the Reason')
  assert.deepEqual([valueOf(quantity(refused)), valueOf(noteBox(refused))], ['3', 'Counted again'], 'what was typed stays')
  await chooseReason(refused, 'Correction')
  await pressSave(refused)
  await confirm(refused)
  assert.deepEqual(setCalls().at(-1), ['set', 4, '1', 3, 2, { reason: 'Counted again', stock_reason: 'Correction' }], 'the second Save is not refused as a change by somebody else')
  assert.equal(asks(refused), '', 'saved: the row is closed')
  await refused.unmount()
  console.log('PASS a refused save keeps everything typed and opens the missing field')

  // Held in several branches: nothing is preselected, the box stays shut, and saving sends no quantity.
  const several = await mount()
  await several.click(several.button(/^edit$/, card(several, 3)))
  const shut = quantity(several)
  assert.equal(shut.getAttribute('disabled') !== null || (shut as unknown as { disabled?: boolean }).disabled === true, true, 'the box waits for a branch')
  assert.equal(valueOf(shut), '')
  await pressSave(several)
  await confirm(several)
  assert.deepEqual(setCalls(), [], 'no branch chosen, no quantity sent')
  await several.unmount()
  console.log('PASS a date held in several branches asks which')

  // Held nowhere: the default branch.
  const none = await mount()
  await none.click(fold(none, 'data-received-empty'))
  await none.click(none.button(/^edit$/, card(none, 2)))
  await none.type(quantity(none), '1')
  await none.type(noteBox(none), 'Found one')
  await pressSave(none)
  await confirm(none)
  assert.deepEqual(setCalls(), [['set', 2, '1', 1, 0, { reason: 'Found one' }]])
  await none.unmount()
  console.log('PASS a date held nowhere starts at the default branch')

  const chosen = await mount()
  await chosen.click(chosen.button(/Branch: /))
  await chosen.click(chosen.find((node) => node.getAttribute('data-branch-pick-row') === '2', 'Warehouse'))
  await chosen.settle()
  assert.deepEqual(calls.at(-1), ['one', '2'], 'one branch is read the way every server answers it')
  assert.deepEqual(shown(chosen), [5, 3], 'only the dates holding stock there')
  assert.ok(!chosen.text().includes('LC Store 3'), 'one branch needs no split')
  await chosen.click(chosen.button(/^edit$/, card(chosen, 5)))
  assert.equal(chosen.findAll((node) => node.getAttribute('data-quantity-branch') !== null).map((node) => node.textContent).join(), 'Warehouse', 'the quantity names its branch')
  calls.length = 0
  await chosen.type(quantity(chosen), '1')
  await chooseReason(chosen, 'Broken')
  await chosen.type(noteBox(chosen), 'Three cracked')
  await pressSave(chosen)
  await confirm(chosen)
  assert.deepEqual(setCalls(), [['set', 5, '2', 1, 4, { reason: 'Three cracked', stock_reason: 'Broken' }]], 'the branch chosen in the filter')
  await chosen.unmount()
  console.log('PASS one chosen branch')
} finally {
  await harness.close()
}
