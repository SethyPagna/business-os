import assert from 'node:assert/strict'
import { createHarness } from './mountedComponentHarness.ts'

// Consistency sweep, 27 Dec 2026: a refused transfer only popped a toast. Each wrong field now takes the red frame, and a right one does not.
const harness = await createHarness({})
const nothing = () => {}
const base = {
  getStockQty: () => 8, onCloseTransfer: nothing, onTransfer: nothing, setTransferForm: nothing, t: (key: string) => key, tr: (_key: string, fallback: string) => fallback,
  transferModal: { id: 5, name: 'Product', unit: 'pc' }, transferSaving: false, transferSourceBranchOptions: [{ value: '1', label: 'Shop' }],
  transferDestinationBranchOptions: [{ value: '2', label: 'Store' }],
}
const app = { t: (key: string) => key, user: { id: 7, role_code: 'admin', permissions: {} }, language: 'en', notify: nothing, settings: {} }
const mount = (transferForm: Record<string, unknown>, transferRefused: boolean) => harness.mount({ component: 'components/inventory/InventoryStockModals.tsx', app, doubles: {}, props: { ...base, transferForm, transferRefused } })
const red = (node: { className?: unknown }) => String((node as { getAttribute: (name: string) => string | null }).getAttribute('class') ?? '').includes('border-red-600')
const fields = (surface: Awaited<ReturnType<typeof mount>>) => ({
  quantity: surface.find(node => node.tagName === 'INPUT' && node.getAttribute('type') === 'number', 'quantity'),
  reason: surface.find(node => node.tagName === 'INPUT' && node.getAttribute('name') === 'inventory_transfer_reason', 'reason'),
  from: surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'Source branch', 'from'),
  to: surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'Destination branch', 'to'),
})

const empty = { from_branch_id: '', to_branch_id: '', quantity: '', reason: '' }
const quiet = await mount(empty, false)
for (const [name, node] of Object.entries(fields(quiet))) assert.ok(!red(node), `${name}: no red before a refusal`)
await quiet.unmount()

const refused = await mount(empty, true)
for (const [name, node] of Object.entries(fields(refused))) assert.ok(red(node), `${name}: red after a refusal while it is empty`)
assert.equal(fields(refused).quantity.getAttribute('aria-invalid'), 'true')
await refused.unmount()

const right = await mount({ from_branch_id: '1', to_branch_id: '2', quantity: '3', reason: 'restock' }, true)
for (const [name, node] of Object.entries(fields(right))) assert.ok(!red(node), `${name}: a filled field is not red`)
await right.unmount()

await harness.close()
console.log('inventoryTransferRedFields passed: the wrong fields take the red frame')
