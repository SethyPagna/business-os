// The filter panel draws each filter as name (left) and value plus choices (right) (owner, 24 Dec 2026).
// Mounts the REAL FilterMenu, opens it and reads what is drawn.
//
// Run: node tests/filterMenuColumns.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { transformSync } from 'esbuild'
import { act } from 'react'
import { createHarness, propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

type Listener = (event: Record<string, unknown>) => void
const captureKeys = new Set<Listener>()
const bubbleKeys = new Set<Listener>()

const harness = await createHarness()
const keySet = (capture: unknown) => (capture === true ? captureKeys : bubbleKeys)
Object.assign(document, {
  addEventListener: (type: string, listener: Listener, capture?: unknown) => { if (type === 'keydown') keySet(capture).add(listener) },
  removeEventListener: (type: string, listener: Listener, capture?: unknown) => { if (type === 'keydown') keySet(capture).delete(listener) },
})

const picked: string[] = []
const option = (id: string | number, label: string, active = false, extra: Record<string, unknown> = {}) => ({ id, label, active, onClick: () => picked.push(String(id)), ...extra })
const many = [option('all', 'All', true), ...Array.from({ length: 9 }, (_, i) => option(`s${i}`, `Supplier ${i}`))]
const app = { t: (key: string) => key, language: 'en' }
const mounted: MountedSurface[] = []
const mountMenu = async (sections: unknown[]) => {
  const surface = await harness.mount({ component: 'components/shared/FilterMenu.tsx', props: { label: 'filters', sections }, app, doubles: {} })
  mounted.push(surface)
  return surface
}

const openPanel = (surface: MountedSurface) => surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'filters', 'Filters trigger'))
const sectionOf = (surface: MountedSurface, id: string) => surface.find((n) => n.getAttribute('data-filter-menu-section') === id, `${id} section`)
const sectionIds = (surface: MountedSurface) => surface.findAll((n) => n.getAttribute('data-filter-menu-section') !== null).map((n) => n.getAttribute('data-filter-menu-section'))
const valueButton = (surface: MountedSurface, id: string) => surface.find((n) => n.getAttribute('data-filter-value') === id, `${id} value button`)
const choices = (surface: MountedSurface, id: string) => sectionOf(surface, id).querySelectorAll('[role="option"]')
const openSection = async (surface: MountedSurface, id: string) => { if (!choices(surface, id).length) await surface.click(valueButton(surface, id)) }
const ticks = (node: MemoryNode) => node.querySelectorAll('[data-filter-tick]').length
const checks = (node: MemoryNode) => node.querySelectorAll('[data-filter-check]').length
const inRightColumn = (node: MemoryNode, card: MemoryNode) => {
  for (let current: MemoryNode | null = node; current && current !== card; current = current.parentNode) if (current.className.split(' ').includes('col-start-2')) return true
  return false
}

const key = (name: string, target: MemoryNode) => {
  const event = { key: name, target, currentTarget: target, defaultPrevented: false, stopped: false, isComposing: false, preventDefault() { event.defaultPrevented = true }, stopPropagation() { event.stopped = true } }
  return event
}
// A browser runs the document's capture listeners first; one that stops the event keeps it from the bubble listeners.
const pressEscape = async (surface: MountedSurface) => {
  const event = key('Escape', document.activeElement as unknown as MemoryNode)
  await act(async () => {
    for (const listener of [...captureKeys]) listener(event)
    if (!event.stopped) for (const listener of [...bubbleKeys]) listener(event)
  })
  await surface.settle()
}
const panelShown = (surface: MountedSurface) => surface.findAll((n) => n.getAttribute('data-filter-menu-section') !== null).length > 0

let failed = 0
async function check(name: string, run: () => Promise<void>): Promise<void> {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`, error) }
  finally { for (const surface of mounted.splice(0)) await surface.unmount() }
}

const basic = [
  { id: 'branch', label: 'Branch', options: [option('all', 'All'), option(1, 'Main store', true), option(2, 'A very long branch name that cannot fit in the column')] },
  { id: 'movement-type', label: 'Activity', options: [option('all', 'All'), option('sale', 'Sale', true), option('purchase', 'Purchase', true)] },
  { id: 'supplier', label: 'Supplier', options: many },
]

try {
  await check('a filter is a two-column card: the name on the left, a value button and the choices on the right', async () => {
    const surface = await mountMenu(basic)
    await openPanel(surface)
    await openSection(surface, 'branch')
    const card = sectionOf(surface, 'branch')
    assert.ok(card.className.includes('grid-cols-[6.5rem_minmax(0,1fr)]'), 'the card is two columns with a 6.5rem name column')
    const name = card.querySelector('[data-filter-menu-section-label="branch"]')!
    assert.equal(name.textContent, 'Branch', 'the name column holds the name and nothing else')
    assert.equal(name.querySelectorAll('button').length, 0, 'no choice sits in the name column')
    assert.ok(inRightColumn(valueButton(surface, 'branch'), card), 'the value button is in the right column')
    assert.equal(choices(surface, 'branch').length, 3)
    for (const row of choices(surface, 'branch')) assert.ok(inRightColumn(row, card), 'every choice is drawn inside the right column')
    await surface.unmount()
  })

  await check('one choice allowed: no tick box, the chosen row carries the check mark; All is an ordinary first row', async () => {
    const surface = await mountMenu(basic)
    await openPanel(surface)
    await openSection(surface, 'branch')
    const rows = choices(surface, 'branch')
    assert.deepEqual(rows.map((row) => row.textContent), ['All', 'Main store', 'A very long branch name that cannot fit in the column'])
    assert.equal(ticks(sectionOf(surface, 'branch')), 0, 'no tick boxes')
    assert.deepEqual(rows.map(checks), [0, 1, 0], 'only the chosen row is marked')
    assert.equal(rows[0].className, rows[2].className, 'All looks like any other unchosen row')
    assert.ok(!rows[0].className.includes('bg-slate-950'), 'no dark bar')
    assert.equal(rows[2].getAttribute('title'), 'A very long branch name that cannot fit in the column', 'a cut name carries its full text')
    assert.equal(valueButton(surface, 'branch').textContent, 'Main store')
    await surface.click(rows[0])
    assert.equal(picked.at(-1), 'all', 'a pick still calls the page')
    await surface.unmount()
  })

  await check('several choices allowed: a tick box on every row but All, and the value reads "first +N"', async () => {
    const surface = await mountMenu(basic)
    await openPanel(surface)
    await openSection(surface, 'movement-type')
    const rows = choices(surface, 'movement-type')
    assert.deepEqual(rows.map(ticks), [0, 1, 1], 'All stands alone (owner, 26 Dec)')
    assert.equal(valueButton(surface, 'movement-type').textContent, 'Sale +1')
    await surface.unmount()
  })

  await check('one filter is open at a time, and more than 8 choices get a search box', async () => {
    const surface = await mountMenu(basic)
    await openPanel(surface)
    await openSection(surface, 'supplier')
    assert.equal(choices(surface, 'branch').length, 0, 'opening another filter closes the first')
    assert.equal(sectionOf(surface, 'supplier').querySelectorAll('input').length, 1)
    assert.equal(choices(surface, 'supplier').length, 10)
    await surface.unmount()
  })

  await check('Up and Down move through the choices', async () => {
    const surface = await mountMenu(basic)
    await openPanel(surface)
    await openSection(surface, 'branch')
    const card = sectionOf(surface, 'branch')
    const rows = choices(surface, 'branch')
    const press = async (name: string) => { await act(async () => { (propsOf(card).onKeyDown as Listener)({ ...key(name, document.activeElement as unknown as MemoryNode), currentTarget: card }) }) }
    valueButton(surface, 'branch').focus()
    await press('ArrowDown')
    assert.equal(document.activeElement as unknown, rows[1], 'Down from the value button lands on the chosen row')
    await press('ArrowDown')
    assert.equal(document.activeElement as unknown, rows[2])
    await press('ArrowDown')
    assert.equal(document.activeElement as unknown, rows[0], 'Down wraps to the first row')
    await press('ArrowUp')
    assert.equal(document.activeElement as unknown, rows[2])
    for (const row of rows) assert.match(row.className, /focus-visible:ring/, 'focus stays visible')
    await surface.unmount()
  })

  await check('a filter with no choices yet says All in the chosen language', async () => {
    const surface = await harness.mount({ component: 'components/shared/FilterMenu.tsx', props: { label: 'filters', sections: [{ id: 'period', label: 'Period', options: [] }] }, app: { t: (key: string) => (key === 'all' ? 'KM-ALL' : key), language: 'km' }, doubles: {} })
    mounted.push(surface)
    await openPanel(surface)
    assert.equal(valueButton(surface, 'period').textContent, 'KM-ALL')
  })

  await check('one Escape closes the panel, with a filter open in it', async () => {
    const surface = await mountMenu(basic)
    await openPanel(surface)
    await openSection(surface, 'branch')
    assert.ok(choices(surface, 'branch').length > 0, 'a filter is open')
    await pressEscape(surface)
    assert.ok(!panelShown(surface), 'the panel closed at the first press')
    await surface.unmount()
  })

  await check('a section in parts draws as that many ordinary filters', async () => {
    const surface = await mountMenu([{ id: 'availability', label: 'Availability', parts: [
      { id: 'availability-stock', label: 'Stock', options: [option('all', 'All', true), option('low', 'Low')] },
      { id: 'availability-branch', label: 'Branch', options: [option('all', 'All', true), option(1, 'Main')] },
    ] }])
    await openPanel(surface)
    assert.deepEqual(sectionIds(surface), ['availability-stock', 'availability-branch'])
    await surface.unmount()
  })

  await check('Availability gives three ordinary filters: Stock, Branch, Groups', async () => {
    const require = createRequire(import.meta.url)
    const code = transformSync(readFileSync(new URL('../src/components/shared/AvailabilityFilterOptions.tsx', import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
    const built = { exports: {} as Record<string, unknown> }
    new Function('require', 'module', 'exports', code)((id: string) => (id.endsWith('multiSelect') ? require('../src/utils/multiSelect.ts') : id === 'react/jsx-runtime' ? require(id) : {}), built, built.exports)
    const buildAvailabilityFilterSection = built.exports.buildAvailabilityFilterSection as (params: Record<string, unknown>) => unknown
    const section = buildAvailabilityFilterSection({ branches: [{ id: 1, name: 'Main' }], stockFilter: 'all', setStockFilter: () => {}, groupFilter: 'all', setGroupFilter: () => {}, branchFilter: '1', setBranchFilter: () => {} })
    const surface = await mountMenu([section])
    await openPanel(surface)
    assert.deepEqual(sectionIds(surface), ['availability-stock', 'availability-branch', 'availability-group'])
    assert.deepEqual(surface.findAll((n) => n.getAttribute('data-filter-menu-section-label') !== null).map((n) => n.textContent), ['Stock', 'Branch', 'Groups'])
    assert.equal(valueButton(surface, 'availability-branch').textContent, 'Main')
    await surface.unmount()
  })

  await check('the Auto-merged and Search mode builders draw through the same rows', async () => {
    const require = createRequire(import.meta.url)
    const load = (file: string) => {
      const code = transformSync(readFileSync(new URL(`../src/components/${file}`, import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
      const built = { exports: {} as Record<string, unknown> }
      new Function('require', 'module', 'exports', code)((id: string) => (id === 'react/jsx-runtime' ? require(id) : {}), built, built.exports)
      return built.exports as Record<string, (params: Record<string, unknown>) => Record<string, unknown>>
    }
    const merged = load('products/AutoMergedFilterOptions.tsx').buildAutoMergedFilterSection({ mergedFilter: 'auto', setMergedFilter: (value: string) => picked.push(value) })
    const mode = load('shared/SearchModeFilterOptions.tsx').buildSearchModeFilterSection({ searchMode: 'AND', setSearchMode: (value: string) => picked.push(value) })
    for (const section of [merged, mode]) assert.equal(section.render, undefined, `${section.id} has no look of its own`)
    const surface = await mountMenu([merged, mode])
    await openPanel(surface)
    await openSection(surface, 'auto_merged')
    assert.deepEqual(choices(surface, 'auto_merged').map((row) => row.textContent), ['All', 'Auto-merged rows only'])
    assert.equal(valueButton(surface, 'auto_merged').textContent, 'Auto-merged rows only')
    assert.equal(ticks(sectionOf(surface, 'auto_merged')), 0)
    await surface.click(choices(surface, 'auto_merged')[0])
    assert.equal(picked.at(-1), 'all')
    await openSection(surface, 'search_mode')
    assert.deepEqual(choices(surface, 'search_mode').map((row) => row.textContent), ['AND', 'OR'])
    assert.equal(valueButton(surface, 'search_mode').textContent, 'AND')
    await surface.click(choices(surface, 'search_mode')[1])
    assert.equal(picked.at(-1), 'OR')
    await surface.unmount()
  })

  await check('which filters take several choices follows how each page handles a pick', async () => {
    const two = () => [option('all', 'All', true), option('a', 'A'), option('b', 'B')]
    const panels: Array<[string, unknown[], Record<string, boolean>]> = [
      ['Sales', [{ id: 'status', label: 'Status', options: [option('all', 'All', true), option('completed', 'Completed'), option('awaiting_payment', 'Not Paid')] }, { id: 'user', label: 'User', options: two() }, { id: 'sort', label: 'Sort', options: two() }], { status: true, user: true, sort: false }],
      ['Users', [{ id: 'role', label: 'Role', multiple: true, options: two() }, { id: 'status', label: 'Status', options: two() }], { role: true, status: false }],
      ['Returns', [{ id: 'scope', label: 'Scope', options: two() }, { id: 'type', label: 'Type', options: two() }, { id: 'grouping', label: 'Group by', options: two() }], { scope: false, type: true, grouping: false }],
      ['Expenses', [{ id: 'type', label: 'Type', multiple: true, options: two() }, { id: 'branch', label: 'Branch', multiple: true, options: two() }], { type: true, branch: true }],
      ['Inventory movements', [{ id: 'movement-type', label: 'Activity', options: two() }, { id: 'movement-user', label: 'User', options: two() }, { id: 'movement-sort', label: 'Sort', options: two() }], { 'movement-type': true, 'movement-user': true, 'movement-sort': false }],
      ['Audit log', [{ id: 'action', label: 'Action', options: two() }, { id: 'sort', label: 'Sort', options: two() }], { action: true, sort: false }],
      ['Records', [{ id: 'record_kind', label: 'Change type', options: [option('a', 'A'), option('b', 'B')] }], { record_kind: true }],
      ['Inventory Check', [{ id: 'brand', label: 'Brand', options: two() }, { id: 'category', label: 'Category', options: two() }], { brand: false, category: false }],
      ['Products', [
        { id: 'availability', label: 'Availability', parts: [{ id: 'availability-stock', label: 'Stock', options: two() }] },
        { id: 'category', label: 'Category', options: [option('cat-all', 'All', true), option('cat-Hair', 'Hair', false, { multiple: true })] },
        { id: 'brand', label: 'Brand', options: two() }, { id: 'row_visibility', label: 'Rows', options: two() },
      ], { 'availability-stock': true, category: true, brand: true, row_visibility: false }],
      ['POS', [{ id: 'availability', label: 'Availability', parts: [{ id: 'availability-stock', label: 'Stock', options: two() }] }, { id: 'brand', label: 'Brand', options: two() }], { 'availability-stock': true, brand: true }],
      ['said by the section', [{ id: 'user', label: 'User', multiple: false, options: two() }, { id: 'x', label: 'X', multiple: true, options: two() }], { user: false, x: true }],
    ]
    for (const [page, sections, expected] of panels) {
      const surface = await mountMenu(sections)
      await openPanel(surface)
      for (const [id, several] of Object.entries(expected)) {
        await openSection(surface, id)
        assert.equal(ticks(sectionOf(surface, id)) > 0, several, `${page}: ${id} takes ${several ? 'several' : 'one'}`)
      }
      await surface.unmount()
    }
  })

  await check('the pages still handle a pick the way the drawing says', async () => {
    const source = (file: string) => readFileSync(new URL(`../src/components/${file}`, import.meta.url), 'utf8')
    const several: Array<[string, RegExp]> = [
      ['sales/Sales.tsx', /setStatusFilter\(toggleMultiValue\(statusFilter/],
      ['sales/Sales.tsx', /setUserFilter\(toggleMultiValue\(userFilter/],
      ['returns/Returns.tsx', /setTypeFilter\(toggleMultiValue\(typeFilter/],
      ['inventory/Inventory.tsx', /setMovFilter\(toggleMultiValue\(movFilter/],
      ['inventory/Inventory.tsx', /setMovementUserFilter\(toggleMultiValue\(movementUserFilter/],
      ['products/Products.tsx', /setStockFilter\(toggleMultiValue\(stockFilter/],
      ['products/Products.tsx', /setGroupFilter\(toggleMultiValue\(groupFilter/],
      ['users/Users.tsx', /setRoleFilter\(toggleMultiValue\(roleFilter/],
      ['utils-settings/AuditLog.tsx', /action: toggleMultiValue\(current\.action/],
      ['shared/RecordsFloat.tsx', /if \(next\.has\(kind\)\) next\.delete\(kind\)/],
      ['products/helpers/productMenuHelpers.ts', /setBrandFilter\(toggleMultiFilterValue/],
      ['pos/POS.tsx', /setPersistedBrand\s*=[^\n]*toggleMultiValue/],
      ['pos/POS.tsx', /setPersistedStock\s*=[^\n]*toggleMultiValue/],
      ['pos/POS.tsx', /setPersistedBranch\s*=[^\n]*toggleMultiValue/],
      ['pos/POS.tsx', /setPersistedGroup\s*=[^\n]*toggleMultiValue/],
    ]
    for (const [file, pattern] of several) assert.match(source(file), pattern, `${file} no longer toggles: revisit allowsSeveral in FilterMenu.tsx`)
    assert.match(source('products/Products.tsx'), /\[stockFilter,\s+setStockFilter\]\s*=\s*useState/, 'Products replaces the stock choice')
    assert.match(source('fees/FeesPage.tsx'), /setTypeFilter\(\(current\) => togglePick\(current, value\)\)/, 'Expenses toggles the type choice')
    assert.match(source('fees/FeesPage.tsx'), /setBranchFilter\(\(current\) => togglePick\(current, String\(branch\.id\)\)\)/, 'and the branch choice')
  })
} finally {
  await harness.close()
}
if (failed) { console.error(`${failed} test(s) failed`); process.exit(1) }
console.log('Filter menu two-column contracts passed')
