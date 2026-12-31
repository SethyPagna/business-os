// A person who may add stock but not see or edit costs adds units to a received date that exists: date, Qty and Note, saved as a count
// correction. No cost, price, expiry, free units or payment is asked or sent. A person with the cost right sends what was sent before.
// Run: node tests/stockSessionAddWithoutCost.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, MemoryNode, propsOf, type MountedSurface } from './mountedComponentHarness.ts'
import { reasonsDouble } from './stockReasonPick.ts'
import {
  applyPaidToLines, buildStockLineRequest, commitSessionBlock, kindNoteLinesRefusal, lineEntryRefusal, normalizeStockSessionDraft,
  sessionLinesRefusal, sessionSteps, type StockSessionLine,
} from '../src/utils/stockSessionDraft.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const product = { id: 7, name: 'Serum 30ml', barcode: '8850001', stock_quantity: 6, selling_price_usd: 9, branch_stock: [{ branch_id: 1, quantity: 6 }] }
const line = (over: Partial<StockSessionLine> = {}): StockSessionLine => ({
  key: 'k', requestId: 'stockline-1', product, productName: product.name, mode: 'add', quantity: 5, freeQuantity: 0, unitCost: '', sellingPrice: '', freeGoods: false, expiryDate: '',
  batchChoice: 11, batchLabel: '12/09/2026', savedReason: '', reason: ' Found behind the shelf ', conditionTag: '', createdProduct: false, status: 'queued', detail: '', quantityOnly: true, ...over,
})
const context = { branchId: '1', receivedDate: '2026-12-28', supplier: { supplierId: 4, supplierName: 'Fixture supplier' }, paymentStatus: 'paid' as const, creditDueDate: '', sessionId: 5, canEditPrice: true, reasonFor: () => 'Written by the app' }
const quantityBody = { productId: 7, type: 'add', quantity: 5, attribution: 'correction', reason: 'Found behind the shelf', branchId: 1, batchId: 11, conditionTag: undefined, sessionId: 5, client_request_id: 'stockline-1' }

// ---- what goes to the server
assert.deepEqual(buildStockLineRequest(line(), context), { key: 'k', wire: 'adjust', body: quantityBody }, 'no cost, price, supplier, date or payment')
// The person with the cost right: the receipt, word for word what it was.
const { quantityOnly: _flag, ...plain } = line({ unitCost: '2.5' })
assert.deepEqual(buildStockLineRequest(plain, context), { key: 'k', wire: 'receive', body: {
  clientRequestId: 'stockline-1', productId: 7, branchId: 1, quantity: 5, batchId: 11, receivedDate: null, expiryDate: null, supplierId: 4, supplierName: 'Fixture supplier',
  unitCostUsd: 2.5, freeGoods: false, reason: 'Found behind the shelf', paymentStatus: 'paid', creditDueDate: null, sessionId: 5,
} })

// ---- the line's rules
const entry = (over: Record<string, unknown>) => lineEntryRefusal({ mode: 'add', hasProduct: true, branchId: '1', quantity: '5', unitCost: '', supplierName: '', lotChoice: 11, lot: { id: 11, quantity: 6 }, canReceive: true, canEditCosts: false, branchQuantity: 6, ...over } as Parameters<typeof lineEntryRefusal>[0])?.key ?? null
assert.deepEqual([entry({}), entry({ lotChoice: 'new', lot: null }), entry({ lotChoice: 'none', lot: null }), entry({ quantity: '0' }), entry({ quantity: '1.5' })],
  [null, 'stock_date_required', 'stock_date_required', 'fast_stockin_qty', 'fast_stockin_qty'])
assert.equal(entry({ canReceive: false }), 'product_cost_edit_required', 'without Adjust nothing changes')
assert.equal(entry({ canEditCosts: true }), 'cost_required', 'with the cost right an Add is a receipt, as before')

// ---- the session: no payment for such lines, and others as before
assert.deepEqual(sessionSteps('add', [line()]), ['items', 'review'])
assert.deepEqual(sessionSteps('add', [line(), line({ key: 'other', quantityOnly: undefined })]), ['items', 'payment', 'review'])
assert.deepEqual(sessionSteps('add', []), ['items', 'payment', 'review'])
const block = (lines: StockSessionLine[]) => commitSessionBlock({ lines, paidAmount: '', paymentStatus: 'paid', creditDueDate: '', canViewCosts: true })
assert.equal(block([line()]), null, 'nothing is paid to a supplier')
assert.equal(sessionLinesRefusal([line()], { supplierName: '' }), null, 'no supplier or cost is asked')
assert.deepEqual(applyPaidToLines([line(), line({ key: 'paid', quantityOnly: undefined, unitCost: '2' })], '20'), { ok: true, lines: [line(), line({ key: 'paid', quantityOnly: undefined, unitCost: '4', typedUnitCost: '2' })] }, 'the paid amount is never spread onto such a line')
const gate = (over: Partial<StockSessionLine>) => kindNoteLinesRefusal([line(over)], '1', () => false)?.messageKey ?? null
assert.deepEqual([gate({}), gate({ reason: ' ' }), gate({ batchChoice: 'new' })], [null, 'stock_note_required', 'stock_date_required'])
assert.equal(normalizeStockSessionDraft({ version: 2, mode: 'add', lines: [line()] }, () => 'minted')!.lines[0].quantityOnly, true, 'a reload keeps what the line is')
console.log('PASS the rules of an Add to an existing date')

const rects = MemoryNode.prototype.getClientRects
MemoryNode.prototype.getClientRects = function (): unknown[] { return this.isConnected ? [{}] : [] }
const harness = await createHarness()
type Wire = { key: string; wire: string; body: Record<string, unknown> }
const commits: Array<{ lines: Wire[]; session: unknown }> = [], notices: string[] = []
let refusal: { code: string; error: string } | null = null
let dates: unknown[] = [{ id: 11, quantity: 6, received_at: '2026-09-12T03:00:00.000Z', lot_code: '2026-09-12', batch_number: 1 }]
// The default Manager's rights: adds stock, neither sees nor edits costs.
const manager = { id: 4, username: 'fixture', role_code: 'manager', permissions: JSON.stringify({ inventory: true, products: true, product_cost_view: false, product_cost_edit: false }) }
async function open(props: Record<string, unknown>): Promise<MountedSurface> {
  return harness.mount({
    component: 'components/inventory/FastStockInModal.tsx',
    props: { tr: (key: string, fallback?: string) => en[key] ?? fallback ?? key, notify: (text: string) => { notices.push(text) }, onClose() {}, onDone() {}, branchOptions: [{ value: '1', label: 'Main branch' }], defaultBranchId: '1', ...props },
    app: { user: manager, t: (key: string) => key, can: () => true, notify() {}, usdSymbol: '$', exchangeRate: 4100 },
    doubles: {
      ...reasonsDouble,
      'api/batchesTransport.ts': { getProductBatches: async () => ({ batches: dates }) },
      'api/inventoryWriteTransport.ts': {
        isDeferredStockInResult: () => false,
        commitFastStockIn: async (lines: Wire[], settled: (value: unknown) => void, options: { session: unknown }) => { commits.push({ lines: structuredClone(lines), session: options.session }); const results = lines.map(item => (refusal ? { ok: false, key: item.key, ...refusal } : { ok: true, key: item.key })); settled(results.map((result, index) => ({ index, result }))); return results },
      },
      'api/methods.ts': { getProductFilters: async () => ({ brands: [] }), searchProducts: async () => ({ items: [], total: 0 }) },
      'api/productSearchIndex.ts': { useProductSearchIndex: () => 0 },
    },
  })
}
const windowOf = (float: MountedSurface) => float.findAll(node => node.getAttribute('data-stock-session-line') !== null)[0]
const inputs = (float: MountedSurface) => float.findAll(node => node.tagName === 'INPUT' && Boolean(windowOf(float)?.contains(node))).map(node => String(node.getAttribute('aria-label') || propsOf(node).placeholder || ''))
const press = (float: MountedSurface, label: string) => float.click(label === 'Add' ? float.find(node => node.tagName === 'BUTTON' && /btn-primary/.test(node.className) && node.textContent === label && Boolean(windowOf(float)?.contains(node)), 'the Add of the window') : float.button(label))
const items = (float: MountedSurface) => float.findAll(node => node.tagName === 'LI' && node.parentElement?.parentElement?.getAttribute('aria-label') === 'Items').map(node => node.textContent)

try {
  {
    localStorage.clear()
    const float = await open({ initialMode: 'add', initialProduct: product, initialHeader: { supplier: { supplierId: 4, supplierName: 'Fixture supplier' } } })
    await float.waitFor(() => float.text().includes('· 6'), 'the received date')
    const fields = inputs(float).join('|')
    assert.match(fields, /Qty/)
    assert.doesNotMatch(fields, /Cost|Price|Wholesale|Expiry|Free|Supplier/i, fields)
    assert.equal(float.findAll(node => node.getAttribute('data-stock-kind-note') === 'note').length, 1, 'the Note is asked, a Reason is not')
    assert.doesNotMatch(float.text(), /Payment|Fixture supplier/, 'no payment step, and no supplier that would not be saved')
    await press(float, 'Add')
    assert.deepEqual([items(float).length, float.text().includes('Write a note.')], [0, true])
    await float.type(float.find(node => node.tagName === 'INPUT' && propsOf(node).placeholder === 'What happened?', 'the note'), 'Found behind the shelf')
    await press(float, 'Add')
    assert.equal(items(float).length, 1)
    assert.doesNotMatch(items(float)[0], /\$/)
    await press(float, 'Next')
    const review = float.find(node => node.getAttribute('data-stock-session-review') !== null, 'the review').textContent
    assert.match(review, /6.*→.*7.*Found behind the shelf/)
    assert.doesNotMatch(review, /\$|Cost|Paid|Price/i, review)
    await press(float, 'Complete Session')
    await float.waitFor(() => commits.length === 1, 'the request')
    const [{ lines, session }] = commits
    assert.equal(session, null)
    assert.deepEqual([lines.length, lines[0].wire], [1, 'adjust'])
    const { client_request_id: requestId, sessionId, ...body } = lines[0].body
    assert.ok(requestId && sessionId)
    assert.deepEqual(JSON.parse(JSON.stringify(body)), { productId: 7, type: 'add', quantity: 1, attribution: 'correction', reason: 'Found behind the shelf', branchId: 1, batchId: 11 })
    await float.unmount()
  }
  {
    localStorage.clear(); dates = []
    const float = await open({ initialMode: 'add', initialProduct: product })
    await float.waitFor(() => float.text().includes(en.stock_add_no_date), 'the sentence')
    await press(float, 'Add')
    assert.equal(items(float).length, 0)
    assert.equal(notices.at(-1), en.stock_add_no_date)
    await float.unmount()
  }
  // Lines handed in by another page are quantity-only too. Held by a waiting count, such a line is never sent again: the approval
  // may count the same units. It is removed and entered again.
  {
    localStorage.clear(); commits.length = 0; dates = [{ id: 11, quantity: 6, received_at: '2026-09-12T03:00:00.000Z', lot_code: '2026-09-12', batch_number: 1 }]
    refusal = { code: 'inventory_check_count_pending', error: 'held' }
    const float = await open({ initialMode: 'add', initialLines: [{ product, quantity: 2, batchId: 11, mode: 'add', reason: 'Found behind the shelf' }] })
    await float.waitFor(() => items(float).length === 1, 'the handed line')
    await press(float, 'Next')
    await press(float, 'Complete Session')
    await float.waitFor(() => commits.length === 1 && float.text().includes(en.inventoryCheckCountPending), 'the refusal')
    const sent = commits[0].lines[0]
    assert.deepEqual([sent.wire, sent.body.attribution, sent.body.unitCostUsd], ['adjust', 'correction', undefined])
    const stored = () => Array.from({ length: localStorage.length }, (_, index) => String(localStorage.getItem(String(localStorage.key(index))))).join('')
    await float.waitFor(() => stored().includes('"needsRemoval":true'), 'the draft keeps the mark')
    refusal = null
    await press(float, 'Next')
    await press(float, 'Complete Session')
    assert.deepEqual([commits.length, items(float).length], [1, 1], 'not sent again, and not dropped')
    await float.click(float.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'Remove', 'the Remove of the line'))
    assert.equal(items(float).length, 0)
    await float.unmount()
  }
  console.log('PASS the stock window of a person without the cost right')
} finally {
  await harness.close()
  MemoryNode.prototype.getClientRects = rects
}
