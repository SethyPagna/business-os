import assert from 'node:assert/strict'
import { createHarness } from './mountedComponentHarness.ts'

// Consistency sweep, 27 Dec 2026: the movements list drew cost columns for everyone. The server already removes the cost fields for an account without
// "View product costs", so those accounts saw "$0"; they now get no cost column, card line or total at all.
const harness = await createHarness({})
const group = { id: 'g1', latest_at: '2026-11-18T03:00:00.000Z', movement_type: 'adjustment', totalQuantity: 2, totalCostUsd: 5, branchSummary: 'Main', userSummary: 'sok' }
const sections = [{ id: 's1', key: 's1', label: 'Today', ids: ['g1'], groups: [{ id: 'a1', key: 'a1', label: 'Adjust', items: [group] }] }]
const nothing = () => {}
const props = (canViewCosts: boolean) => ({
  canViewCosts, movementColorClass: () => '', PaginationControls: () => null, expandedMovementGroups: new Set(['g1']), expandedMovementPages: {}, exportMovementGroups: nothing,
  fmtTime: () => '10:00', fmtUSD: (value: number) => `$${value}`, getMovementActionGroupRecordCount: () => 1, getMovementRecordCount: () => 1, getMovementSectionRecordCount: () => 1,
  getMovementGroupPage: () => ({ items: [{ id: 1, product_name: 'Product', quantity: 2, movement_type: 'adjustment', total_cost_usd: canViewCosts ? 5 : undefined }], page: 1, pageSize: 10, total: 1, totalPages: 1 }),
  inventoryExportItems: [], isMovementScopeFullySelected: () => false, isMovementScopePartiallySelected: () => false, loading: false, movementEndDate: '', movementEndTime: '', movementMeta: { page: 1, pageSize: 100, total: 1, totalPages: 1 },
  movementSections: sections, movementSelectAllRef: { current: null }, movementSelectMode: false, movementStartDate: '', movementStartTime: '', onToggleMovementSelectMode: nothing, openMovementDetail: nothing,
  selectedMovementGroups: [], selectedMovementIds: new Set(), setSelectedMovementIds: nothing, setExpandedMovementGroupPage: nothing, setMovementEndDate: nothing, setMovementEndTime: nothing, setMovementMeta: nothing,
  setMovementStartDate: nothing, setMovementStartTime: nothing, showMovementActionGroups: true, t: (key: string) => key, toggleAllMovementSelection: nothing, toggleMovementGroup: nothing, toggleMovementScopeSelection: nothing,
  toggleMovementSectionCollapsed: nothing, toggleMovementSelection: nothing, tr: (key: string, fallback?: string) => fallback ?? key, collapsedMovementSections: new Set(), visibleMovementGroups: [group],
})
const app = { t: (key: string) => key, user: { id: 7, role_code: 'employee', permissions: { inventory: true } }, language: 'en', notify: nothing, settings: {} }
const mount = (canViewCosts: boolean) => harness.mount({ component: 'components/inventory/InventoryMovementsSurface.tsx', app, doubles: {}, props: props(canViewCosts) })
const headers = (surface: Awaited<ReturnType<typeof mount>>) => surface.findAll(node => node.tagName === 'TH').map(node => node.textContent.trim())

const allowed = await mount(true)
assert.ok(headers(allowed).includes('cost') && headers(allowed).includes('total'), `with the right: the cost columns (${headers(allowed)})`)
assert.ok(allowed.text().includes('$5'), 'and the figures')
await allowed.unmount()

const denied = await mount(false)
assert.ok(!headers(denied).includes('cost') && !headers(denied).includes('total'), `without the right: no cost column (${headers(denied)})`)
assert.ok(!denied.text().includes('$'), 'and no money at all, not even $0')
assert.equal(new Set(denied.findAll(node => node.tagName === 'TD' && node.getAttribute('colspan') !== null).map(node => node.getAttribute('colspan'))).has('7'), false, 'the spanning rows follow the narrower table')
await denied.unmount()

await harness.close()
console.log('inventoryMovementsCostRight passed: cost columns only with the cost right')
