// The approver's window for a submitted count (release 46): a line below stock shows the counter's reason and note, may be changed, and asks both where nobody said why; units above stock
// need a received date; nothing is sent while something is missing, and a refusal by the server's rule keeps everything typed.
// Run: node tests/inventoryCheckApprovalCause.test.ts
import assert from 'node:assert/strict'
import { createHarness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { pack } from './inventoryCheckTasksWorld.ts'
import { chooseReason, reasonButton, reasonsDouble, SAVED_REASONS } from './stockReasonPick.ts'

const harness = await createHarness({})
const sent: unknown[] = [], asked: Array<[number, number]> = []
const item = (product_id: number, counted: number, more: Record<string, unknown> = {}) => ({ product_id, state: 'issue', counted_quantity: counted, baseline_quantity: 8, current_quantity: 8, reason: null, stock_reason: null, note: null, revision: 1,
  product_snapshot: { id: product_id, name: `Product ${product_id}` }, ...more })
const approval = { status: 'pending', lines: 5, applied: 0, submitted_at: '2026-12-20T02:00:00.000Z', can_approve: true }
const items = [
  item(11, 6, { reason: 'Broken: Box torn', stock_reason: 'Broken', note: 'Box torn' }),
  item(12, 7, { reason: 'Count differs from stock' }),
  item(13, 10, { reason: 'Seen on the shelf', note: 'Seen on the shelf' }),
  item(14, 5, { reason: 'Old words', note: 'Old words' }),
  item(15, 4),
]
const words = pack('en')
const dates = (...rows: Array<[id: number, received_at: string | null, quantity: number, lot_code?: string]>) => ({ batches: rows.map(([id, received_at, quantity, lot_code = null]) => ({ id, received_at, quantity, lot_code, expiry_date: null })) })
let readDates: () => Promise<unknown> = async () => dates([90, '2026-09-02', 0], [91, '2026-10-01', 8])
const props = { approval, items, branchId: 3, canDecide: true, busy: false, t: (key: string) => words[key], onApprove: (choices: unknown) => { sent.push(choices) }, onReject: () => {}, onAccept: (id: number, choices: unknown) => { sent.push([id, choices]) } }
const mount = (more: Record<string, unknown> = {}) => harness.mount({ component: 'components/inventory/InventoryCheckApprovalPanel.tsx', app: {},
  doubles: { ...reasonsDouble, 'api/batchesTransport.ts': { getProductBatches: (product: number, branch: number) => { asked.push([product, branch]); return readDates() } },
    'api/inventoryChecksTransport.ts': { readInventoryCheckLots: async () => ({ productId: 13, branchId: 3, lots: [{ batchId: 91, receivedAt: '2026-10-01', expiry: null, lotCode: null, batchNumber: 2, quantity: 8 }] }) } },
  props: { ...props, ...more } })

const surface: MountedSurface = await mount()
await surface.settle()
const causeOf = (id: number) => surface.find(node => node.getAttribute('data-approval-cause') === String(id), `cause of ${id}`)
const approveAll = () => surface.find(node => node.getAttribute('data-approval-action') === 'approve', 'Approve all')
const reasonOf = (id: number) => reasonButton(surface, causeOf(id))
const noteOf = (id: number) => surface.findAll(node => node.tagName === 'INPUT' && node.getAttribute('type') === 'text' && causeOf(id).contains(node))[0]
const saidOf = (id: number) => causeOf(id).querySelectorAll('[data-approval-said]')[0]?.textContent
const gapsOf = (id: number) => causeOf(id).querySelectorAll('[data-stock-gap]').length
const valueOf = (node: MemoryNode) => (node as unknown as { value: string }).value
const focused = () => (surface.body.ownerDocument as unknown as { activeElement: MemoryNode | null }).activeElement
await surface.waitFor(() => reasonOf(12)?.textContent === words.stock_reason_choose, 'the saved reasons')

// What the counter said stands on the line; a line nobody explained asks both, not red before a press.
assert.equal(saidOf(11), 'Broken: Box torn')
assert.equal(reasonOf(11), undefined, 'what the counter said is not asked again')
assert.equal(saidOf(13), 'Seen on the shelf', 'units above stock show the counter\'s note')
assert.equal(reasonOf(13), undefined, 'and ask no reason')
assert.ok(reasonOf(12) && noteOf(12) && reasonOf(15), 'a lowered line without a reason asks it')
assert.equal(valueOf(noteOf(14)), 'Old words', 'words of an older count stay as its note')
assert.equal([11, 12, 13, 14, 15].reduce((sum, id) => sum + gapsOf(id), 0), 0, 'nothing is red before a press')

// Nothing goes while a reason, a note or the date is missing: all are red, the first has the cursor.
await surface.click(approveAll())
assert.equal(sent.length, 0, 'nothing is sent with a line unexplained')
assert.deepEqual([12, 13, 14, 15].map(gapsOf), [2, 1, 1, 2])
assert.ok(focused() === reasonOf(12), 'the cursor is in the first gap')

// One reason, used for all that have none; a line's own words stay.
await chooseReason(surface, 'Missing', causeOf(12))
const useForOthers = () => surface.findAll(node => node.getAttribute('data-approval-use-for-others') !== null)
assert.equal(useForOthers().length, 0, 'a reason without its note is not offered to others')
await surface.type(noteOf(12), 'Not on the shelf')
assert.equal(useForOthers().length, 1); assert.ok(causeOf(12).contains(useForOthers()[0]))
await surface.click(useForOthers()[0])
assert.equal(useForOthers().length, 0, 'then nothing is left to fill')
assert.equal(reasonOf(14)!.textContent, 'Missing'); assert.equal(valueOf(noteOf(14)), 'Old words')
assert.equal(valueOf(noteOf(15)), 'Not on the shelf')
await surface.click(approveAll())
assert.equal(sent.length, 0, 'the date is still missing')
const dateOf = (id: number) => surface.find(node => node.getAttribute('data-approval-date') === String(id), 'received date')
assert.deepEqual(asked, [[13, 3]], 'the dates of that product at the branch of the count, read once')
await surface.click(surface.button('Choose a received date', dateOf(13)))
const offered = () => surface.findAll(node => !!node.getAttribute('data-app-select-option')).map(node => node.textContent)
assert.deepEqual(offered(), ['01/10/2026 · 8', '02/09/2026 · 0'], 'every date with its stock, the newest first, also one without stock')
await surface.click(surface.find(node => node.getAttribute('data-app-select-option') === '91', '01/10/2026'))
await surface.click(approveAll())
const all = [{ productId: 12, stock_reason: 'Missing', note: 'Not on the shelf' }, { productId: 13, found_batch_id: 91 }, { productId: 14, stock_reason: 'Missing', note: 'Old words' }, { productId: 15, stock_reason: 'Missing', note: 'Not on the shelf' }]
assert.deepEqual(sent, [all], 'only what was set goes; the counter\'s own stands for line 11')

// The approver may change what the counter said.
await surface.click(causeOf(11).querySelectorAll('[data-approval-cause-change]')[0])
await surface.waitFor(() => reasonOf(11)?.textContent === 'Broken', 'the counter\'s reason in the list')
await chooseReason(surface, 'Water damage', causeOf(11))
sent.length = 0
await surface.click(surface.findAll(node => node.getAttribute('data-approval-line-action') === 'accept')[0])
assert.deepEqual(sent, [[11, [{ productId: 11, stock_reason: 'Water damage' }]]], 'one line accepted on its own carries only its own change')

// The server refuses a reason that left the list since: its line turns red, everything typed stays.
const kept = SAVED_REASONS.items.splice(SAVED_REASONS.items.findIndex(entry => entry.label === 'Water damage'), 1)
await surface.render({ ...props, refused: { 11: 'stock_reason_required' } })
await surface.waitFor(() => gapsOf(11) === 1, 'the refused reason turns red')
assert.ok(causeOf(11).textContent.includes('Choose a reason.'))
assert.equal(valueOf(noteOf(11)), 'Box torn')
assert.equal(valueOf(noteOf(15)), 'Not on the shelf', 'and so do the words of the other lines')
SAVED_REASONS.items.push(...kept)

// Dates that did not load are read again; "no received date" is said only when the product has none.
await surface.unmount()
readDates = async () => { throw new Error('offline') }
const offline = await mount({ items: [items[2]] })
await offline.waitFor(() => offline.text().includes('Received dates not loaded'), 'the failed read')
assert.equal(offline.text().includes('No received date to choose'), false)
readDates = async () => dates()
await offline.click(offline.button('Try again'))
await offline.waitFor(() => offline.text().includes('No received date to choose'), 'the answer without a date')
await offline.unmount()

// An approver who may not view Inventory is refused the product's dates: the count's own list stands in.
readDates = async () => { throw Object.assign(new Error('You do not have permission to perform this action'), { status: 403 }) }
const narrow = await mount({ items: [items[2]] })
await narrow.waitFor(() => narrow.text().includes('Choose a received date'), 'the dates of the count')
assert.equal(narrow.text().includes('Received dates not loaded'), false)
await narrow.click(narrow.button('Choose a received date'))
assert.equal(narrow.find(node => node.getAttribute('data-app-select-option') === '91', 'the date').textContent, '01/10/2026 · 8')
await narrow.unmount()

// Units found of a product without stock: its empty received date is there to choose, and the line is approved with it.
readDates = async () => dates([95, '2026-09-02', 0])
sent.length = 0
const found = await mount({ items: [item(16, 3, { baseline_quantity: 0, current_quantity: 0, reason: 'Behind the shelf', note: 'Behind the shelf' })] })
await found.waitFor(() => found.text().includes('Choose a received date'), 'the empty date')
assert.equal(found.text().includes('No received date to choose'), false)
await found.click(found.button('Choose a received date'))
await found.click(found.find(node => node.getAttribute('data-app-select-option') === '95', '02/09/2026 · 0'))
await found.click(found.find(node => node.getAttribute('data-approval-action') === 'approve', 'Approve all'))
assert.deepEqual(sent, [[{ productId: 16, found_batch_id: 95 }]])
await found.unmount()

// Every line that differs needs somebody's words (owner, 31 Dec 2026): above stock, and dates that only swapped units, a note where the counter gave nothing; one note serves all of them.
readDates = async () => dates([91, '2026-10-01', 8])
sent.length = 0
const swapped = { baseline_quantity: 8, lot_lines: [{ batch_id: 91, scope: 'lot', counted: 4, seen: 5 }, { batch_id: 92, scope: 'lot', counted: 4, seen: 3 }] }
const higher = await mount({ items: [item(17, 9, { found_batch_id: 91 }), item(18, 8, swapped), item(19, 9, { found_batch_id: 91, reason: 'Correction', stock_reason: 'Correction' }), item(20, 9, { found_batch_id: 91, reason: 'Two boxes', note: 'Two boxes' })] })
await higher.waitFor(() => higher.text().includes('Correction'), 'the lines')
const lineOf = (id: number) => higher.find(node => node.getAttribute('data-approval-cause') === String(id), `cause of ${id}`)
const notesOf = (id: number) => higher.findAll(node => node.tagName === 'INPUT' && node.getAttribute('type') === 'text' && lineOf(id).contains(node))
assert.deepEqual([17, 18, 19, 20].map(id => notesOf(id).length), [1, 1, 0, 0], 'the counter\'s reason or note is enough')
assert.equal(reasonButton(higher, lineOf(17)), undefined, 'a higher figure asks no reason of the list')
await higher.click(higher.find(node => node.getAttribute('data-approval-action') === 'approve', 'Approve all'))
assert.equal(sent.length, 0, 'nothing is sent without words')
assert.deepEqual([17, 18].map(id => lineOf(id).querySelectorAll('[data-stock-gap]').length), [1, 1])
assert.ok(lineOf(17).textContent.includes('Write a note.'))
await higher.type(notesOf(17)[0], 'Behind the shelf')
await higher.click(higher.find(node => node.getAttribute('data-approval-use-for-others') !== null, 'one note for the others'))
assert.equal(valueOf(notesOf(18)[0]), 'Behind the shelf')
await higher.click(higher.find(node => node.getAttribute('data-approval-action') === 'approve', 'Approve all'))
assert.deepEqual(sent, [[{ productId: 17, note: 'Behind the shelf' }, { productId: 18, note: 'Behind the shelf' }]])
await higher.unmount()

// A count that needs nothing said is one press.
const plain = await mount({ items: [items[0]] })
sent.length = 0
await plain.click(plain.find(node => node.getAttribute('data-approval-action') === 'approve', 'Approve all'))
assert.deepEqual(sent, [[]])
await plain.unmount()

await harness.close()
console.log('PASS count approval: reason, note and received date of each line, one reason for all that have none, a refused reason asked again, nothing sent with a gap')
