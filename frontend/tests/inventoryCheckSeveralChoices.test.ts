import assert from 'node:assert/strict'
import { createTasksWorld, open, pack, viewerUser, type Surface } from './inventoryCheckTasksWorld.ts'
import { forgetDeviceDrafts } from './inventoryCheckDeviceDrafts.ts'

// Owner, 27 Dec 2026 (A240, A241): filters take several choices with All alone, and the branch is All, one or several for looking, chosen on the search row. Counting needs exactly one branch.
const world = await createTasksWorld({ branches: [{ id: 1, name: 'Main' }, { id: 2, name: 'Second' }, { id: 3, name: 'Third' }] })
const words = pack('en')
world.user = viewerUser('admin')
const reset = () => { forgetDeviceDrafts(); world.calls.length = 0; world.notices.length = 0; world.failures = {} }
const lastList = () => world.ofRoute('list').at(-1)!.params
const rows = (surface: Surface) => surface.findAll(node => node.getAttribute('data-inventory-check-row') !== null)
const chip = (surface: Surface) => surface.find(node => node.getAttribute('data-branch-pick') === 'chip', 'branch chip').querySelectorAll('button')[0]
const branchRow = (surface: Surface, key: string) => surface.find(node => node.getAttribute('data-branch-pick-row') === key, `branch row ${key}`)
const pickBranch = async (surface: Surface, key: string) => {
  if (!surface.findAll(node => node.getAttribute('data-branch-pick-row') !== null).length) await surface.click(chip(surface))
  await surface.click(branchRow(surface, key))
  // A tick is sent when the menu closes; All closes it by itself.
  if (surface.findAll(node => node.getAttribute('data-branch-pick-row') !== null).length) await surface.click(chip(surface))
}
const railChip = (surface: Surface, label: string) => surface.find(node => node.tagName === 'BUTTON' && (node.getAttribute('class') ?? '').includes('chip-rail-item') && node.textContent.startsWith(label), `rail chip ${label}`)
const openSection = async (surface: Surface, section: string) => {
  if (!surface.findAll(node => node.getAttribute('data-filter-menu-section') !== null).length) await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === words.filters, 'Filters'))
  const header = surface.find(node => node.getAttribute('data-filter-menu-section') === section, `${section} section`)
  if (header.querySelectorAll('[role="option"]').length === 0) await surface.click(surface.button(/./, header))
  return surface.find(node => node.getAttribute('data-filter-menu-section') === section, `${section} section`)
}
const choose = async (surface: Surface, section: string, option: string) => {
  const header = await openSection(surface, section)
  await surface.click(surface.find(node => node.getAttribute('role') === 'option' && header.contains(node) && node.textContent === option, `${option} in ${section}`))
}

// ---- several stock states and several brands; All alone clears them ----
{
  reset(); open('products')
  const surface = await world.mount()
  await choose(surface, 'stockState', words.low_stock)
  await choose(surface, 'stockState', words.out_of_stock)
  assert.equal(lastList().stockState, 'low_stock,out_of_stock', 'two stock states are asked together')
  await choose(surface, 'brand', 'Dior')
  await choose(surface, 'brand', 'Lancome')
  assert.equal(lastList().brand, 'Dior,Lancome')
  await choose(surface, 'stockState', words.all)
  assert.ok(!lastList().stockState, 'All alone clears the stock states')
  assert.equal(lastList().brand, 'Dior,Lancome', 'and leaves the brands')
  await surface.unmount()
}

// ---- the branch chip sits on the search row; several branches are for looking: their stock added up, no counting, and it says why ----
{
  reset(); open('products')
  const surface = await world.mount()
  const searchRow = surface.find(node => node.getAttribute('data-inventory-check-search-row') !== null, 'search row')
  assert.ok(searchRow.querySelectorAll('[data-branch-pick]').length === 1, 'the chip is on the search row')
  const filters = await openSection(surface, 'stockState')
  assert.ok(filters, 'filters open')
  assert.equal(surface.findAll(node => node.getAttribute('data-filter-menu-section') === 'branchId').length, 0, 'the branch is no longer also a Filters choice')
  world.calls.length = 0
  const box = () => surface.find(node => node.getAttribute('data-inventory-check-search-row') !== null, 'search row').querySelectorAll('input')[0]
  await surface.type(box(), 'Pro')
  await new Promise(resolve => setTimeout(resolve, 500))
  await pickBranch(surface, '1')
  assert.equal(String(lastList().branchId), '1')
  assert.equal(lastList().query, 'Pro', 'choosing a branch keeps what was searched')
  assert.equal(String((box() as unknown as { value: string }).value), 'Pro', 'and the box still says it')
  await pickBranch(surface, '2')
  assert.equal(String(lastList().branchId), '1,2', 'two branches are asked together')
  assert.equal(String(world.ofRoute('overlay').at(-1)?.params.branchId ?? '1,2'), '1,2')
  assert.equal(surface.findAll(node => node.getAttribute('data-check-count') !== null).length, 0, 'nothing can be counted across branches')
  assert.ok(surface.text().includes(words.inventory_check_count_one_branch), 'and it says to choose one branch')
  assert.ok(rows(surface)[0].textContent.includes('16'), `the row adds up the two branches' stock (${rows(surface)[0].textContent})`)
  await pickBranch(surface, '2')
  assert.equal(String(lastList().branchId), '1', 'unticking one leaves the other, and it can be counted')
  assert.ok(surface.findAll(node => node.getAttribute('data-check-count') !== null).length > 0)
  await pickBranch(surface, 'all')
  assert.ok(!lastList().branchId, 'All alone')
  await surface.unmount()
}

// ---- two ticks, one load, and the focus stays on the chip (the page draws itself again for a new choice) ----
{
  reset(); open('products')
  const surface = await world.mount()
  const before = world.ofRoute('list').length
  await surface.click(chip(surface))
  await surface.click(branchRow(surface, '1'))
  await surface.click(branchRow(surface, '2'))
  assert.equal(world.ofRoute('list').length, before, 'two ticks of two branches are All again: nothing to load')
  await surface.click(branchRow(surface, '1'))
  assert.equal(world.ofRoute('list').length, before, 'ticks load nothing')
  await surface.click(chip(surface))
  assert.equal(world.ofRoute('list').length, before + 1, 'one load when the menu closes')
  assert.equal(String(lastList().branchId), '2')
  assert.equal(chip(surface).ownerDocument.activeElement, chip(surface), 'the focus is back on the chip')
  await surface.unmount()
}

// ---- choosing All drops what the all-branches list cannot take: two check states (review, 27 Dec) ----
{
  reset(); open('products')
  world.summaryExtra = { waiting: 2 }
  const surface = await world.mount()
  await pickBranch(surface, '1')
  const states =() => surface.find(node => node.getAttribute('data-inventory-check-status-rail') !== null, 'status rail')
  const chips = () => states().querySelectorAll('button')
  await surface.click(chips()[1])
  await surface.click(chips()[2])
  assert.ok(String(lastList().checkState).includes(','), 'two states on one branch')
  await pickBranch(surface, 'all')
  assert.ok(!String(lastList().checkState ?? '').includes(','), `All branches asks for no state list (${lastList().checkState})`)
  await surface.unmount()
  world.summaryExtra = {}
}

// ---- a count belongs to one branch: beside the summed stock of several, no counted number is shown ----
{
  reset(); open('products')
  world.checks.set(1, { at: '2026-11-19T04:00:00.000Z', state: 'issue', counted_quantity: 5, approval: 'waiting', branch_id: 1 })
  const surface = await world.mount()
  await pickBranch(surface, '1')
  const counted = () => surface.findAll(node => node.getAttribute('data-check-counted') !== null)
  assert.equal(counted().length, 1, 'one branch: the waiting count shows its number')
  await pickBranch(surface, '2')
  assert.equal(counted().length, 0, `several branches: no single branch's number beside the sum (${rows(surface)[0].textContent})`)
  assert.ok(rows(surface)[0].textContent.includes('alice'), 'who counted last is still shown')
  world.checks.clear()
  await surface.unmount()
}

// ---- several check states on the rail ----
{
  reset(); open('products')
  world.summaryExtra = { waiting: 2 }
  const surface = await world.mount()
  await pickBranch(surface, '1')
  await surface.click(railChip(surface, words.inventory_check_status_not_checked))
  await surface.click(railChip(surface, words.inventory_check_approval_pending))
  assert.equal(lastList().checkState, 'not_checked,waiting', 'two states together')
  await surface.click(railChip(surface, words.all))
  assert.ok(!lastList().checkState, 'All alone on the rail')
  world.summaryExtra = {}
  await surface.unmount()
}

forgetDeviceDrafts()
await world.harness.close()
console.log('inventoryCheckSeveralChoices passed: several stock states and brands, the branch chip on the search row, several branches for looking only')
