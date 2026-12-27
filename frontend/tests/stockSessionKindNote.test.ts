// The real stock window asks Operation and Note wherever a person lowers stock, and sends exactly what he chose and wrote (owner, A258 and A263, 27 Dec 2026).
// Run: node tests/stockSessionKindNote.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, MemoryNode, propsOf, type MountedSurface } from './mountedComponentHarness.ts'
import { buildStockLineRequest, kindNoteLinesRefusal, lineEntryHasTypedValues, normalizeStockSessionDraft, type StockSessionLine } from '../src/utils/stockSessionDraft.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const product = { id: 7, name: 'Serum 30ml', barcode: '8850001', stock_quantity: 6, branch_stock: [{ branch_id: 1, quantity: 6 }] }
const line = (over: Partial<StockSessionLine>): StockSessionLine => ({
  key: 'k', requestId: 'stockline-1', product, productName: product.name, mode: 'remove', quantity: 2, freeQuantity: 0, unitCost: '', sellingPrice: '', freeGoods: false, expiryDate: '',
  batchChoice: 11, batchLabel: '12/09/2026', expectedLotQuantity: 6, kind: 'broken', reason: ' Cap broken ', conditionTag: '', createdProduct: false, status: 'queued', detail: '', ...over,
})
const context = { branchId: '1', receivedDate: '2026-12-28', supplier: { supplierId: null, supplierName: '' }, paymentStatus: 'paid' as const, creditDueDate: '', sessionId: 5, canEditPrice: false, reasonFor: () => 'Written by the app' }
const sent = (over: Partial<StockSessionLine>) => { const body = buildStockLineRequest(line(over), context).body as Record<string, unknown>; return { reason: body.reason, removal_kind: body.removal_kind } }

// ---- what goes to the server
assert.deepEqual(sent({}), { reason: 'Cap broken', removal_kind: 'broken' })
assert.deepEqual(sent({ kind: '', reason: '' }), { reason: undefined, removal_kind: undefined }, 'nothing is written for the person: the server refuses it by name')
assert.deepEqual(sent({ mode: 'set', quantity: 4, setScope: 'lot', kind: 'count', reason: 'Counted twice' }), { reason: 'Counted twice', removal_kind: 'count' })
assert.deepEqual(sent({ mode: 'set', quantity: 8, setScope: 'lot', kind: 'count', reason: 'Two behind the shelf' }), { reason: 'Two behind the shelf', removal_kind: undefined }, 'a higher figure has a note and no operation')
assert.deepEqual(sent({ conditionTag: 'Damaged', kind: 'lost', reason: 'Box wet' }), { reason: 'Box wet', removal_kind: undefined }, 'set aside as damaged stays in the shop')
assert.deepEqual(sent({ mode: 'add', conditionTag: 'Damaged', kind: '', reason: '' }), { reason: 'Written by the app', removal_kind: undefined }, 'control: Add keeps its own words')

// ---- items from before the question
const gate = (over: Partial<StockSessionLine>, wasSent = false) => kindNoteLinesRefusal([line(over)], '1', () => wasSent)?.messageKey ?? null
assert.deepEqual([gate({}), gate({ kind: '' }), gate({ reason: '  ' }), gate({ kind: '', status: 'saved' }), gate({ mode: 'add', kind: '', reason: '' })], [null, 'stock_kind_required', 'stock_note_required', null, null])
assert.equal(gate({ kind: '' }, true), null, 'a line that already went out goes again as it was, to get its saved answer')
const { kind: _kind, ...before } = line({})
const restored = normalizeStockSessionDraft({ version: 2, mode: 'remove', lines: [before, { ...before, kind: 'loss' }, { ...before, kind: 'lost' }] }, () => 'minted')!
assert.deepEqual(restored.lines.map(entry => entry.kind), ['', '', 'lost'], 'an old line stays, without an operation')
const row = { quantity: '1', unitCost: '', sellingPrice: '', expiryDate: '', holdsNewProduct: false }
assert.deepEqual([lineEntryHasTypedValues({ ...row, kind: '', note: '' }, row), lineEntryHasTypedValues({ ...row, kind: 'lost', note: '' }, row), lineEntryHasTypedValues({ ...row, kind: '', note: 'x' }, row)], [false, true, true], 'a scan does not throw an operation or a note away')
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
      'api/batchesTransport.ts': { getProductBatches: async () => ({ batches: [{ id: 11, quantity: 6, received_at: '2026-09-12T03:00:00.000Z', lot_code: '2026-09-12', batch_number: 1 }] }) },
      'api/inventoryWriteTransport.ts': {
        getInventoryReasons: async () => ({}), isDeferredStockInResult: () => false,
        commitFastStockIn: async (lines: Wire[], settled: (value: unknown) => void) => { commits.push(structuredClone(lines)); const results = lines.map(entry => ({ ok: true, key: entry.key })); settled(results.map((result, index) => ({ index, result }))); return results },
      },
      'api/methods.ts': { getProductFilters: async () => ({ brands: [] }), searchProducts: async () => ({ items: [], total: 0 }) },
      'api/productSearchIndex.ts': { useProductSearchIndex: () => 0 },
    },
  })
  return float
}
const asked = (float: MountedSurface) => String(float.findAll(node => node.getAttribute('data-stock-kind-note') !== null)[0]?.getAttribute('data-stock-kind-note') ?? '')
const choose = (float: MountedSurface, kind: string) => float.call(float.find(node => propsOf(node).type === 'radio' && propsOf(node).value === kind, kind), 'onChange', [{}])
const note = (float: MountedSurface) => float.find(node => node.tagName === 'INPUT' && propsOf(node).placeholder === 'What happened?', 'the note')
const amount = (float: MountedSurface, label: string) => float.find(node => node.tagName === 'INPUT' && node.getAttribute('aria-label') === label, label)
const entry = (float: MountedSurface) => float.findAll(node => node.getAttribute('data-stock-session-entry') !== null)[0]
// "Add" is also the name of a mode at the top: the entry row's own button first.
const press = (float: MountedSurface, label: string) => float.click(label === 'Add' || label === 'Save' ? float.button(label, entry(float)) : float.button(label))
const items = (float: MountedSurface) => float.findAll(node => node.tagName === 'LI' && node.parentElement?.parentElement?.getAttribute('aria-label') === 'Items').map(node => node.textContent)
const ready = (float: MountedSurface) => float.waitFor(() => float.text().includes('· 6'), 'the received date')

try {
  {
    localStorage.clear()
    const float = await open({ initialMode: 'remove', initialProduct: product })
    await ready(float)
    assert.equal(asked(float), 'kind-note', 'Remove asks both')
    assert.equal(float.findAll(node => propsOf(node).id === 'stock-session-reason' || node.getAttribute('aria-label') === 'Manage reasons').length, 0, 'no list of reasons beside it')
    await press(float, 'Add')
    assert.deepEqual([items(float).length, float.text().includes('Choose Count, Broken or Lost.'), float.text().includes('Write a note.')], [0, true, true], 'refused: nothing is queued, and both say what to do')
    await choose(float, 'broken'); await float.type(note(float), 'Cap broken')
    await press(float, 'Add')
    assert.equal(items(float).length, 1)
    assert.match(items(float)[0], /−1.*Broken/, 'the item shows its operation')
    assert.equal(asked(float), '', 'and the row is empty again: nothing is carried to the next line')
    await press(float, 'Next')
    assert.match(float.find(node => node.getAttribute('data-stock-session-review') !== null, 'the review').textContent, /Broken.*Cap broken/, 'the review shows both')
    await press(float, 'Complete Session')
    await float.waitFor(() => commits.length === 1, 'the request')
    assert.deepEqual([commits[0][0].body.type, commits[0][0].body.quantity, commits[0][0].body.batchId, commits[0][0].body.removal_kind, commits[0][0].body.reason], ['remove', 1, 11, 'broken', 'Cap broken'])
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
    assert.equal(asked(float), 'kind-note', 'a lower one asks both')
    await float.unmount()
  }
  {
    // The products chosen on the Products page arrive as lines nobody has explained yet; so does a line from an older draft.
    localStorage.clear(); notices.length = 0
    const float = await open({ initialMode: 'remove', initialLines: [{ product, quantity: 2, mode: 'remove', batchId: 11 }, { product: { ...product, id: 8, name: 'Toner', barcode: '8850002' }, quantity: 1, mode: 'remove', batchId: 11, kind: 'lost', reason: 'Not on the shelf' }] })
    await press(float, 'Next')
    assert.equal(float.findAll(node => node.getAttribute('data-stock-session-review') !== null).length, 0, 'the first line stops Next')
    assert.deepEqual(notices, ['Choose Count, Broken or Lost.'])
    await ready(float)
    assert.deepEqual([asked(float), float.text().includes('Write a note.')], ['kind-note', true], 'and it opens with both marked')
    await press(float, 'Same as above')
    await press(float, 'Save')
    assert.deepEqual(items(float).map(text => /Lost.*Not on the shelf/.test(text) || text), [true, true], 'one tap took the words of the line above')
    await press(float, 'Next')
    assert.equal(float.findAll(node => node.getAttribute('data-stock-session-review') !== null).length, 1)

    // The same session, stored on its last step by a version that did not ask.
    const key = Object.keys(localStorage).concat(Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? '')).find(name => (localStorage.getItem(name) || '').includes('Toner'))
    assert.ok(key, 'control: the draft is stored')
    const stored = localStorage.getItem(key)!
    await float.unmount()
    localStorage.setItem(key, stored.replaceAll('"kind":"lost"', '"was":"lost"'))
    const older = await open({ initialMode: 'remove' })
    assert.equal(older.findAll(node => node.getAttribute('data-stock-session-review') !== null).length, 1, 'control: it opens on the last step')
    const already = commits.length
    await press(older, 'Complete Session')
    assert.equal(commits.length, already, 'nothing is sent without an operation')
    assert.equal(older.findAll(node => node.getAttribute('data-stock-session-review') !== null).length, 0, 'it goes back to the items')
    await older.unmount()
  }
  {
    localStorage.clear()
    const float = await open({ initialMode: 'add', initialProduct: product, initialHeader: { supplier: { supplierId: 4, supplierName: 'Fixture supplier' } } })
    assert.equal(asked(float), '', 'stock that comes in is asked neither')
    assert.equal(float.findAll(node => propsOf(node).id === 'stock-session-reason').length, 1, 'and keeps its own reason, with the saved ones')
    await float.unmount()
  }
  console.log('PASS the stock window: Remove and a lower Set ask Operation and Note, refuse the gap, show both, and send exactly those')
} finally {
  await harness.close()
  MemoryNode.prototype.getClientRects = rects
}
