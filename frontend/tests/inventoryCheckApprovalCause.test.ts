// The approver's window for a submitted count (release 46, A258): each open line says its Operation and Note, a loss is named with its units, extra units need a received date, and
// nothing is sent while something is missing.
// Run: node tests/inventoryCheckApprovalCause.test.ts
import assert from 'node:assert/strict'
import { createHarness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { chooseOperation } from './inventoryCheckCauseSteps.ts'

const harness = await createHarness({})
const sent: unknown[] = []
const item = (product_id: number, counted: number, more: Record<string, unknown> = {}) => ({ product_id, state: 'issue', counted_quantity: counted, baseline_quantity: 8, current_quantity: 8, reason: null, revision: 1,
  product_snapshot: { id: product_id, name: `Product ${product_id}` }, ...more })
const approval = { status: 'pending', lines: 3, applied: 0, submitted_at: '2026-12-20T02:00:00.000Z', can_approve: true }
const items = [
  item(11, 6, { reason: 'Box torn', removal_kind: 'broken' }),
  item(12, 7),
  item(13, 10, { reason: 'Seen on the shelf' }),
]
const mount = () => harness.mount({ component: 'components/inventory/InventoryCheckApprovalPanel.tsx', app: {},
  doubles: { 'api/inventoryChecksTransport.ts': { readInventoryCheckLots: async () => ({ productId: 13, branchId: 3, lots: [{ batchId: 91, receivedAt: '2026-10-01', expiry: null, quantity: 8 }] }) } },
  props: { approval, items, branchId: 3, canDecide: true, busy: false, t: (key: string) => key, onApprove: (choices: unknown) => { sent.push(choices) }, onReject: () => {}, onAccept: (id: number, choices: unknown) => { sent.push([id, choices]) } } })

const surface: MountedSurface = await mount()
await surface.settle()
const causeOf = (id: number) => surface.find(node => node.getAttribute('data-approval-cause') === String(id), `cause of ${id}`)
const inCause = (id: number) => (node: MemoryNode) => causeOf(id).contains(node)
const approveAll = () => surface.find(node => node.getAttribute('data-approval-action') === 'approve', 'Approve all')
const kindOf = (id: number) => surface.findAll(node => node.getAttribute('data-approval-kind') !== null && inCause(id)(node))[0]
const inputsOf = (id: number, type: 'radio' | 'text') => surface.findAll(node => node.tagName === 'INPUT' && node.getAttribute('type') === type && inCause(id)(node))

// The counter's Operation stands and is named with its units; the line needs nothing more. The totals name the loss.
assert.ok(kindOf(11).textContent.includes('2'), 'two units, broken')
assert.equal(kindOf(11).getAttribute('data-approval-kind'), 'broken')
assert.equal(inputsOf(11, 'radio').length, 0, 'what the counter said is not asked again')
assert.equal(inputsOf(12, 'radio').length, 3, 'a count nobody explained asks Count, Broken or Lost')
assert.equal(surface.findAll(node => node.getAttribute('data-approval-loss') === 'broken').length, 1, 'the loss is in the totals')

// Nothing goes while the Operation, the Note or the date is missing.
await surface.click(approveAll())
assert.equal(sent.length, 0, 'nothing is sent with a line unexplained')
assert.equal(causeOf(12).querySelectorAll('[role="radiogroup"]')[0].getAttribute('aria-invalid'), 'true')
const date = surface.find(node => node.getAttribute('data-approval-date') === '13', 'received date')
assert.equal(date.getAttribute('aria-invalid'), 'true', 'units above stock need a received date')

await chooseOperation(surface, inputsOf(12, 'radio')[2])
await surface.type(inputsOf(12, 'text')[0], 'Not on the shelf')
await surface.click(approveAll())
assert.equal(sent.length, 0, 'the date is still missing')
await surface.type(surface.find(node => node.getAttribute('data-approval-date') === '13', 'received date'), '91')
assert.ok(surface.findAll(node => node.getAttribute('data-approval-loss') === 'lost').length === 1, 'and the lost unit joins the totals')
await surface.click(approveAll())
assert.deepEqual(sent, [[{ productId: 12, removal_kind: 'lost', note: 'Not on the shelf' }, { productId: 13, found_batch_id: 91 }]], 'only what was set goes; the counter\'s own stands for line 11')

// One line accepted on its own carries only its own choice.
sent.length = 0
await surface.click(surface.findAll(node => node.getAttribute('data-approval-line-action') === 'accept')[1])
assert.deepEqual(sent, [[12, [{ productId: 12, removal_kind: 'lost', note: 'Not on the shelf' }]]])

await surface.unmount()
await harness.close()
console.log('PASS count approval: Operation, Note and received date of each line, the loss named, nothing sent with a gap')
