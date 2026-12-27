// Owner A230 (26 Dec): the Inventory list reads search row, pager, column headers, rows; the Columns button stands at the far right of the
// header row (in the search row where there is no header row); and the "Mark every product ... as matching stock" buttons are gone.
//
// Run: node tests/inventoryHeaderOrder.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createTasksWorld, open, rowOf, viewerUser, type Surface } from './inventoryCheckTasksWorld.ts'
import { forgetDeviceDrafts } from './inventoryCheckDeviceDrafts.ts'

const world = await createTasksWorld({ branches: [{ id: 1, name: 'Main' }] })
const order = (surface: Surface) => surface.findAll(() => true)
const at = (surface: Surface, node: unknown) => order(surface).indexOf(node as never)
const width = (sheet: boolean) => {
  Object.assign(window, { innerWidth: sheet ? 1280 : 390 })
  window.matchMedia = ((query: string) => ({ matches: query === (sheet ? '(min-width: 1024px)' : '(max-width: 767px)'), media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia
  globalThis.matchMedia = window.matchMedia
}
world.user = viewerUser('admin')

for (const sheet of [true, false]) {
  width(sheet); forgetDeviceDrafts(); open('products')
  const surface = await world.mount()
  const search = surface.find(node => node.getAttribute('id') === 'inventory-check-search', 'search')
  const pager = surface.find(node => node.getAttribute('data-inventory-check-pager') === 'top', 'top pager')
  const header = surface.find(node => node.getAttribute('data-inventory-check-sheet-header') !== null, 'header')
  const columns = surface.find(node => node.getAttribute('data-inventory-check-sales-controls') !== null, 'columns control')
  const row = rowOf(surface, 1)
  assert.ok(at(surface, search) < at(surface, pager) && at(surface, pager) < at(surface, row), `${sheet ? 'PC' : 'phone'}: search, pager, rows`)
  // The header is drawn from 1024px only (hidden by class below it), so its place matters only there.
  if (sheet) assert.ok(at(surface, pager) < at(surface, header) && at(surface, header) < at(surface, row), 'PC: the pager stands before the column headers')
  const headerRow = surface.findAll(node => node.getAttribute('data-inventory-check-header-row') !== null)
  if (sheet) {
    assert.equal(headerRow.length, 1)
    assert.ok(headerRow[0].contains(header) && headerRow[0].contains(columns) && at(surface, header) < at(surface, columns), 'the Columns button ends the header row')
    assert.ok(!header.contains(columns), 'and is not inside the screen-reader-hidden titles')
  } else {
    assert.equal(headerRow.length, 0, 'no header row on a phone')
    assert.ok(pager.parentNode!.contains(columns) && at(surface, pager) < at(surface, columns) && at(surface, columns) < at(surface, row), 'phone: Columns stands beside Next, on the page row')
  }
  assert.equal(surface.findAll(node => node.getAttribute('data-selection-action') === 'mark').length, 0, 'no whole-page mark button')
  await surface.unmount()
}

const rows = readFileSync(new URL('../src/components/inventory/InventoryCheckListRows.tsx', import.meta.url), 'utf8')
assert.doesNotMatch(rows, /onMarkChecked|canMarkChecked|openGroupsOnly/)
for (const language of ['en', 'km']) {
  const pack = readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')
  assert.doesNotMatch(pack, /inventory_check_mark_(page_checked|open_groups)/, `${language}: the unused texts are gone`)
}
await world.harness.close()
console.log('PASS inventory: search row, pager, column headers, rows; Columns in the header row; no whole-page mark')
