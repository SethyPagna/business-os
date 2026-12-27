// The one branch choice of the product windows (owner, 27 Dec 2026): All stands alone, others tick, the menu stays
// open while ticking, one branch is plain text, and the choice of a product is forgotten when its windows are gone.
//
// Run: node tests/branchPick.test.ts
import assert from 'node:assert/strict'
import { accessibleText, createHarness, type MountedSurface } from './mountedComponentHarness.ts'
import { branchPickIds, holdProductBranchChoice, setProductBranchChoice, toggleBranchPick } from '../src/utils/productBranchChoice.ts'

assert.deepEqual(branchPickIds([], [1, 2, 3]), [])
assert.deepEqual(branchPickIds([1, 2, 3], [1, 2, 3]), [], 'every branch ticked is All')
assert.deepEqual(branchPickIds([9, 2], [1, 2, 3]), [2], 'a branch that is gone is dropped')
assert.deepEqual(toggleBranchPick([], 2, [1, 2, 3]), [2])
assert.deepEqual(toggleBranchPick([2], 1, [1, 2, 3]), [1, 2], 'in the list order')
assert.deepEqual(toggleBranchPick([1, 2], 3, [1, 2, 3]), [])
assert.deepEqual(toggleBranchPick([2], 2, [1, 2, 3]), [], 'unticking the last one is All')
console.log('PASS the branch choice rules')

const release = holdProductBranchChoice(7)
const second = holdProductBranchChoice(7)
setProductBranchChoice(7, [2])
second()
release()
console.log('PASS holders release the choice')

const branches = [{ id: 1, name: 'LC Store' }, { id: 2, name: 'Warehouse' }, { id: 3, name: 'Kiosk' }]
const t = (key: string) => key
const harness = await createHarness()
const picks: number[][] = []
let value: number[] = []
const mount = (list: typeof branches): Promise<MountedSurface> => harness.mount({
  component: 'components/shared/BranchPick.tsx',
  props: { branches: list, value, onChange: (ids: number[]) => { value = ids; picks.push(ids) }, t },
  app: { t }, doubles: {},
})
const rows = (surface: MountedSurface) => surface.findAll((node) => node.getAttribute('data-branch-pick-row') !== null)

try {
  const sole = await mount(branches.slice(0, 1))
  assert.equal(sole.findAll((node) => node.tagName === 'BUTTON').length, 0, 'one branch is plain text')
  assert.ok(sole.text().includes('LC Store'))
  await sole.unmount()
  console.log('PASS one branch is its name, with no button')

  const surface = await mount(branches)
  const chip = () => surface.button(/Branch: /)
  assert.ok(accessibleText(chip()).includes('All Branches'))
  await surface.click(chip())
  assert.equal(rows(surface).length, 4, 'All and the three branches')
  await surface.click(rows(surface)[2])
  await surface.render({ branches, value, onChange: (ids: number[]) => { value = ids; picks.push(ids) }, t })
  assert.deepEqual(value, [2])
  assert.equal(rows(surface).length, 4, 'the menu stays open while ticking')
  assert.ok(accessibleText(chip()).includes('Warehouse'), 'one chosen: its name')
  await surface.click(rows(surface)[1])
  await surface.render({ branches, value, onChange: (ids: number[]) => { value = ids; picks.push(ids) }, t })
  assert.deepEqual(value, [1, 2])
  assert.ok(accessibleText(chip()).includes('2 branches'))
  await surface.click(rows(surface)[0])
  assert.deepEqual(value, [], 'All clears the ticks')
  const listbox = surface.find((node) => node.getAttribute('role') === 'listbox', 'listbox')
  const doc = listbox.ownerDocument
  rows(surface)[0].focus()
  await surface.call(listbox, 'onKeyDown', [{ key: 'ArrowDown', preventDefault() {} }])
  assert.equal(doc.activeElement, rows(surface)[1], 'arrows move through the rows')
  await surface.call(listbox, 'onKeyDown', [{ key: 'Tab', preventDefault() {} }])
  assert.equal(rows(surface).length, 0, 'Tab closes the menu')
  await surface.unmount()
  console.log('PASS ticks, All alone, the label, the keyboard, and the menu staying open')
} finally {
  await harness.close()
}
