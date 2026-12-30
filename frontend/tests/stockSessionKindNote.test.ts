// The real stock window asks Reason and Note wherever a person lowers stock, and sends exactly what he chose and wrote (owner, A263 and A274, 28 Dec 2026).
// Run: node tests/stockSessionKindNote.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, MemoryNode, propsOf, type MountedSurface } from './mountedComponentHarness.ts'
import { chooseReason, reasonsDouble } from './stockReasonPick.ts'
import { buildStockLineRequest, kindNoteLinesRefusal, lineEntryHasTypedValues, normalizeStockSessionDraft, type StockSessionLine } from '../src/utils/stockSessionDraft.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const product = { id: 7, name: 'Serum 30ml', barcode: '8850001', stock_quantity: 6, branch_stock: [{ branch_id: 1, quantity: 6 }] }
const line = (over: Partial<StockSessionLine>): StockSessionLine => ({
  key: 'k', requestId: 'stockline-1', product, productName: product.name, mode: 'remove', quantity: 2, freeQuantity: 0, unitCost: '', sellingPrice: '', freeGoods: false, expiryDate: '',
  batchChoice: 11, batchLabel: '12/09/2026', expectedLotQuantity: 6, savedReason: 'Broken', reason: ' Cap broken ', conditionTag: '', createdProduct: false, status: 'queued', detail: '', ...over,
})
const context = { branchId: '1', receivedDate: '2026-12-28', supplier: { supplierId: null, supplierName: '' }, paymentStatus: 'paid' as const, creditDueDate: '', sessionId: 5, canEditPrice: false, reasonFor: () => 'Written by the app' }
const sent = (over: Partial<StockSessionLine>) => { const body = buildStockLineRequest(line(over), context).body as Record<string, unknown>; assert.ok(!('removal_kind' in body), 'the group is the server\'s to decide'); return { reason: body.reason, stock_reason: body.stock_reason } }

// ---- what goes to the server
assert.deepEqual(sent({}), { reason: 'Cap broken', stock_reason: 'Broken' })
assert.deepEqual(sent({ savedReason: '', reason: '' }), { reason: undefined, stock_reason: undefined }, 'nothing is written for the person: the server refuses it by name')
assert.deepEqual(sent({ mode: 'set', quantity: 4, setScope: 'lot', savedReason: 'Correction', reason: 'Counted twice' }), { reason: 'Counted twice', stock_reason: 'Correction' })
assert.deepEqual(sent({ mode: 'set', quantity: 8, setScope: 'lot', savedReason: 'Correction', reason: 'Two behind the shelf' }), { reason: 'Two behind the shelf', stock_reason: undefined }, 'a higher figure has a note and no reason to choose')
assert.deepEqual(sent({ conditionTag: 'Damaged', savedReason: 'Missing', reason: 'Box wet' }), { reason: 'Box wet', stock_reason: undefined }, 'set aside as damaged stays in the shop')
assert.deepEqual(sent({ mode: 'add', conditionTag: 'Damaged', savedReason: '', reason: '' }), { reason: 'Written by the app', stock_reason: undefined }, 'control: Add keeps its own words')

// ---- items from before the question
const gate = (over: Partial<StockSessionLine>, wasSent = false) => kindNoteLinesRefusal([line(over)], '1', () => wasSent)?.messageKey ?? null
assert.deepEqual([gate({}), gate({ savedReason: '' }), gate({ reason: '  ' }), gate({ savedReason: '', status: 'saved' }), gate({ mode: 'add', savedReason: '', reason: '' })], [null, 'stock_reason_required', 'stock_note_required', null, null])
assert.equal(gate({ savedReason: '' }, true), null, 'a line that already went out goes again as it was, to get its saved answer')
const { savedReason: _savedReason, ...before } = line({})
const restored = normalizeStockSessionDraft({ version: 2, mode: 'remove', lines: [before, { ...before, savedReason: 7 }, { ...before, savedReason: 'Missing' }] }, () => 'minted')!
assert.deepEqual(restored.lines.map(entry => [entry.savedReason, entry.reason]), [['', ' Cap broken '], ['', ' Cap broken '], ['Missing', ' Cap broken ']], 'an old line stays with its words, without a reason')
const row = { quantity: '1', unitCost: '', sellingPrice: '', expiryDate: '', holdsNewProduct: false }
assert.deepEqual([lineEntryHasTypedValues({ ...row, savedReason: '', note: '' }, row), lineEntryHasTypedValues({ ...row, savedReason: 'Missing', note: '' }, row), lineEntryHasTypedValues({ ...row, savedReason: '', note: 'x' }, row)], [false, true, true], 'a scan does not throw a reason or a note away')
console.log('PASS what a lowered line sends, and which stored lines may go on')

const rects = MemoryNode.prototype.getClientRects
MemoryNode.prototype.getClientRects = function (): unknown[] { return this.isConnected ? [{}] : [] }
const harness = await createHarness()
type Wire = { key: string; wire: string; body: Record<string, unknown> }
const commits: Wire[][] = [], notices: string[] = []
async function open(props: Record<string, unknown>): Promise<MountedSurface> {
  const float = await harness.mount({
    component: 'components/inventory/FastStockInModal.tsx',
    props: { tr: (key: string, fallback?: string) => en[key] ?? fallback ?? key, notify: (text: string) => { notices.push(text) }, onClose() {}, onDone() {}, branchOptions: [{ value: '1', label: 'Main branch' }], defaultBranchId: '1', ...props },
    app: { user: { id: 3, username: 'fixture', role_code: 'admin' }, t: (key: string) => key, can: () => true, notify() {}, usdSymbol: '$', exchangeRate: 4100 },
    doubles: {
      ...reasonsDouble,
      'api/batchesTransport.ts': { getProductBatches: async () => ({ batches: [{ id: 11, quantity: 6, received_at: '2026-09-12T03:00:00.000Z', lot_code: '2026-09-12', batch_number: 1 }] }) },
      'api/inventoryWriteTransport.ts': {
        isDeferredStockInResult: () => false,
        commitFastStockIn: async (lines: Wire[], settled: (value: unknown) => void) => { commits.push(structuredClone(lines)); const results = lines.map(entry => ({ ok: true, key: entry.key })); settled(results.map((result, index) => ({ index, result }))); return results },
      },
      'api/methods.ts': { getProductFilters: async () => ({ brands: [] }), searchProducts: async () => ({ items: [], total: 0 }) },
      'api/productSearchIndex.ts': { useProductSearchIndex: () => 0 },
    },
  })
  return float
}
const asked = (float: MountedSurface) => String(float.findAll(node => node.getAttribute('data-stock-kind-note') !== null)[0]?.getAttribute('data-stock-kind-note') ?? '')
const note = (float: MountedSurface) => float.find(node => node.tagName === 'INPUT' && propsOf(node).placeholder === 'What happened?', 'the note')
const amount = (float: MountedSurface, label: string) => float.find(node => node.tagName === 'INPUT' && node.getAttribute('aria-label') === label, label)
const entry = (float: MountedSurface) => float.findAll(node => node.getAttribute('data-stock-session-line') !== null)[0]
// "Add" is also the name of a mode at the top: the window's own button first.
const press = (float: MountedSurface, label: string) => float.click(label === 'Add' || label === 'Save' ? float.find(node => node.tagName === 'BUTTON' && /btn-primary/.test(node.className) && node.textContent === label && Boolean(entry(float)?.contains(node)), `the ${label} of the window`) : float.button(label))
const items = (float: MountedSurface) => float.findAll(node => node.tagName === 'LI' && node.parentElement?.parentElement?.getAttribute('aria-label') === 'Items').map(node => node.textContent)
const ready = (float: MountedSurface) => float.waitFor(() => float.text().includes('· 6'), 'the received date')

try {
  {
    localStorage.clear()
    const float = await open({ initialMode: 'remove', initialProduct: product })
    await ready(float)
    assert.equal(asked(float), 'reason-note', 'Remove asks both')
    assert.equal(float.findAll(node => propsOf(node).id === 'stock-session-reason').length, 0, 'the free reason of an Add is not beside it')
    await press(float, 'Add')
    assert.deepEqual([items(float).length, float.text().includes('Choose a reason.'), float.text().includes('Write a note.')], [0, true, true], 'refused: nothing is queued, and both say what to do')
    await chooseReason(float, 'Broken'); await float.type(note(float), 'Cap broken')
    await press(float, 'Add')
    assert.equal(items(float).length, 1)
    assert.match(items(float)[0], /−1.*Broken/, 'the item shows its reason')
    assert.equal(asked(float), '', 'and the row is empty again: nothing is carried to the next line')
    await press(float, 'Next')
    assert.match(float.find(node => node.getAttribute('data-stock-session-review') !== null, 'the review').textContent, /Broken.*Cap broken/, 'the review shows both')
    await press(float, 'Complete Session')
    await float.waitFor(() => commits.length === 1, 'the request')
    assert.deepEqual([commits[0][0].body.type, commits[0][0].body.quantity, commits[0][0].body.batchId, commits[0][0].body.stock_reason, commits[0][0].body.reason], ['remove', 1, 11, 'Broken', 'Cap broken'])
    await float.unmount()
  }
  {
    localStorage.clear()
    const float = await open({ initialMode: 'set', initialProduct: product })
    await ready(float)
    assert.equal(asked(float), 'note', 'Set without a figure yet')
    await float.type(amount(float, 'Set to'), '8')
    assert.equal(asked(float), 'note', 'a higher figure asks the note')
    await float.type(amount(float, 'Set to'), '6')
    assert.equal(asked(float), '', 'the same figure asks nothing')
    await float.type(amount(float, 'Set to'), '4')
    assert.equal(asked(float), 'reason-note', 'a lower one asks both')
    await float.unmount()
  }
  {
    // The products chosen on the Products page arrive as lines nobody has explained yet; so does a line from an older draft.
    localStorage.clear(); notices.length = 0
    const float = await open({ initialMode: 'remove', initialLines: [{ product, quantity: 2, mode: 'remove', batchId: 11 }, { product: { ...product, id: 8, name: 'Toner', barcode: '8850002' }, quantity: 1, mode: 'remove', batchId: 11, savedReason: 'Missing', reason: 'Not on the shelf' }] })
    await press(float, 'Next')
    assert.equal(float.findAll(node => node.getAttribute('data-stock-session-review') !== null).length, 0, 'the first line stops Next')
    assert.deepEqual(notices, ['Choose a reason.'])
    await ready(float)
    assert.deepEqual([asked(float), float.text().includes('Write a note.')], ['reason-note', true], 'and it opens with both marked')
    await press(float, 'Same as above')
    await press(float, 'Save')
    assert.deepEqual(items(float).map(text => /Not on the shelf.*Missing/.test(text) || text), [true, true], 'one tap took the words of the line above')
    await press(float, 'Next')
    assert.equal(float.findAll(node => node.getAttribute('data-stock-session-review') !== null).length, 1)

    // The same session, stored on its last step by a version that did not ask.
    const key = Object.keys(localStorage).concat(Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? '')).find(name => (localStorage.getItem(name) || '').includes('Toner'))
    assert.ok(key, 'control: the draft is stored')
    const stored = localStorage.getItem(key)!
    await float.unmount()
    localStorage.setItem(key, stored.replaceAll('"savedReason":"Missing"', '"was":"Missing"'))
    const older = await open({ initialMode: 'remove' })
    assert.equal(older.findAll(node => node.getAttribute('data-stock-session-review') !== null).length, 1, 'control: it opens on the last step')
    const already = commits.length
    await press(older, 'Complete Session')
    assert.equal(commits.length, already, 'nothing is sent without a reason')
    assert.equal(older.findAll(node => node.getAttribute('data-stock-session-review') !== null).length, 0, 'it goes back to the items')
    await older.unmount()
  }
  {
    localStorage.clear()
    const float = await open({ initialMode: 'add', initialProduct: product, initialHeader: { supplier: { supplierId: 4, supplierName: 'Fixture supplier' } } })
    assert.equal(asked(float), '', 'stock that comes in is asked neither')
    await float.click(float.button('More'))
    assert.equal(float.findAll(node => propsOf(node).id === 'stock-session-reason').length, 1, 'and keeps its own reason, with the saved ones')
    await float.unmount()
  }
  console.log('PASS the stock window: Remove and a lower Set ask Reason and Note, refuse the gap, show both, and send exactly those')
} finally {
  await harness.close()
  MemoryNode.prototype.getClientRects = rects
}
