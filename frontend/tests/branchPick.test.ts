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

  // ---- applyOnClose: ticks stay in the open menu; closing it sends the choice once (lead, 27 Dec) ----
  const sent: number[][] = []
  let applied: number[] = []
  const onApply = (ids: number[]) => { applied = ids; sent.push(ids) }
  const props = () => ({ branches: branches.map((entry) => ({ ...entry })), value: [...applied], onChange: onApply, t, applyOnClose: true })
  const held = await harness.mount({ component: 'components/shared/BranchPick.tsx', props: props(), app: { t }, doubles: {} })
  const button = () => held.button(/Branch: /)
  const selected = () => rows(held).filter((node) => node.getAttribute('aria-selected') === 'true').map((node) => node.getAttribute('data-branch-pick-row'))
  const key = async (name: string) => held.call(held.find((node) => node.getAttribute('role') === 'listbox', 'listbox'), 'onKeyDown', [{ key: name, preventDefault() {}, stopPropagation() {} }])

  await held.click(button())
  await held.click(rows(held)[2])
  await held.click(rows(held)[1])
  assert.equal(sent.length, 0, 'nothing is sent while the menu is open')
  assert.deepEqual(selected(), ['1', '2'], 'the menu shows the ticks')
  assert.ok(accessibleText(button()).includes('All Branches'), 'the chip still says what is loaded')
  await held.render(props())
  assert.deepEqual(selected(), ['1', '2'], 'a re-render behind the menu keeps the ticks')
  assert.equal(rows(held).length, 4, 'and the menu stays open')
  await held.click(button())
  await held.render(props())
  assert.deepEqual(sent, [[1, 2]], 'two ticks, one load, when the chip closes it')
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(button().ownerDocument.activeElement, button(), 'the focus is back on the chip, not on a row that is gone')

  await held.click(button())
  await held.click(rows(held)[2])
  await key('Escape')
  assert.equal(rows(held).length, 0, 'Escape closes')
  assert.equal(sent.length, 1, 'and sends nothing')
  assert.equal(button().ownerDocument.activeElement, button(), 'focus is back on the chip')

  await held.click(button())
  assert.deepEqual(selected(), ['1', '2'], 'the dropped ticks are not remembered')
  await held.click(rows(held)[2])
  await held.click(rows(held)[2])
  await key('Tab')
  assert.equal(sent.length, 1, 'the same choice as before sends nothing')

  await held.click(button())
  await held.click(rows(held)[3])
  await key('Tab')
  await held.render(props())
  assert.deepEqual(sent.at(-1), [], 'every branch ticked is All')
  assert.equal(sent.length, 2, 'Tab applies once')

  await held.click(button())
  await held.click(rows(held)[1])
  await key('Tab')
  await held.render(props())
  await held.click(button())
  await held.click(rows(held)[0])
  assert.deepEqual(sent.at(-1), [], '"All branches" applies at once')
  assert.equal(sent.length, 4)
  assert.equal(rows(held).length, 0, 'and closes')
  await held.unmount()

  const only = await harness.mount({ component: 'components/shared/BranchPick.tsx', props: { ...props(), branches: branches.slice(0, 1) }, app: { t }, doubles: {} })
  assert.equal(only.findAll((node) => node.tagName === 'BUTTON' && /Branch: /.test(node.getAttribute('aria-label') || '')).length, 0, 'one branch: no menu to open')
  assert.ok(only.text().includes('LC Store'))
  await only.unmount()
  console.log('PASS applyOnClose: one send per closed menu, Escape drops, a re-render keeps the ticks')
} finally {
  await harness.close()
}
