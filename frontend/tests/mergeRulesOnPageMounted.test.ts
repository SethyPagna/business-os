// The merge window on the page (owner A256 and the merge rules): a Keep both mark is said but never refuses, removing the
// stock is offered only when the server allows it, and an earlier merge losing its Undo is said before confirming.
//
// Run: node tests/mergeRulesOnPageMounted.test.ts
import assert from 'node:assert/strict'
import { createHarness, type MountedSurface } from './mountedComponentHarness.ts'
import { mergeCrossesKeepBoth, twinDismissalKey } from '../src/utils/productTwinDismissals.ts'

const marks = new Set([twinDismissalKey('barcode', '885000041'), twinDismissalKey('name', 'synthetic serum'), twinDismissalKey('leadingzero', '601')])
const row = (name: string, barcode: string) => ({ name, barcode })
assert.equal(mergeCrossesKeepBoth(marks, row('A', '885000041'), row('B', ' 885000041 ')), true, 'a marked barcode')
assert.equal(mergeCrossesKeepBoth(marks, row('Synthetic Serum', '1111'), row('synthetic serum ', '2222')), true, 'a marked name')
assert.equal(mergeCrossesKeepBoth(marks, row('A', '601'), row('B', '0601')), true, 'a marked leading-zero barcode')
assert.equal(mergeCrossesKeepBoth(marks, row('A', '885000041'), row('B', '885000042')), false)
assert.equal(mergeCrossesKeepBoth(marks, row('', ''), row('', '')), false, 'two empty rows share nothing')
console.log('PASS the marks two rows share')

const harness = await createHarness()
const mount = (props: Record<string, unknown>): Promise<MountedSurface> => harness.mount({
  component: 'components/products/MergeStockChoiceDialog.tsx',
  props: {
    t: (key: string) => key, keeperName: 'Kept', discardedName: 'Other', needsChoice: true, working: false, onConfirm() {}, onClose() {},
    impact: { productId: 2, totalQuantity: 3, lotCount: 1, branches: [{ branchId: 1, branchName: 'LC Store', quantity: 3, lotCount: 1 }] }, ...props,
  },
  app: { t: (key: string) => key, user: { id: 2, role_permissions: {} }, notify() {} },
  doubles: {},
})
const marked = (surface: MountedSurface, name: string) => surface.findAll((node) => node.getAttribute(name) !== null).length
const radios = (surface: MountedSurface) => surface.findAll((node) => node.tagName === 'INPUT' && node.getAttribute('type') === 'radio').length

try {
  const plain = await mount({})
  assert.equal(radios(plain), 2, 'a server that says nothing keeps both choices')
  for (const name of ['data-merge-kept-both', 'data-merge-closes-undo', 'data-merge-remove-refused', 'data-merge-old-sales']) assert.equal(marked(plain, name), 0, name)
  await plain.unmount()

  const ruled = await mount({ keptBoth: true, closesMergeUndo: 1, mayRemoveStock: false })
  assert.equal(marked(ruled, 'data-merge-kept-both'), 1)
  assert.equal(marked(ruled, 'data-merge-closes-undo'), 1)
  assert.equal(radios(ruled), 1, 'only the merge choice without the right')
  assert.equal(marked(ruled, 'data-merge-remove-refused'), 1)
  await ruled.unmount()
  console.log('PASS the merge window says the mark, the lost Undo and the missing right')
} finally {
  await harness.close()
}
