// A person who may add stock but not see or edit costs adds units to a received date that exists: date, Qty and Note, saved as a count
// correction. No cost, price, expiry, free units or payment is asked or sent. A person with the cost right sends what was sent before.
// Run: node tests/stockSessionAddWithoutCost.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { act } from 'react'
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
const harness = await createHarness({ observe: ['api/methods.ts', 'api/productSearchIndex.ts', 'components/products/forms/ProductForm.tsx', 'utils/receivingProductAttempt.ts'] })
// The product form is stood in: its Save is called with what a filled form sends.
const forms: Array<(payload: Record<string, unknown>) => unknown> = []
const created: Array<Record<string, unknown>> = []
type Wire = { key: string; wire: string; body: Record<string, unknown> }
const commits: Array<{ lines: Wire[]; session: unknown }> = [], notices: string[] = []
let refusal: { code: string; error: string } | null = null
let refusalFor: (item: Wire) => { code: string; error: string } = () => refusal!
let dates: unknown[] = [{ id: 11, quantity: 6, received_at: '2026-09-12T03:00:00.000Z', lot_code: '2026-09-12', batch_number: 1 }]
// The branch figure the server holds, read again before a quantity-only line is sent.
let figure = 6, unreadable = false
// Products the server no longer lists.
const gone = new Set<number>()
const reads: Array<{ ids: unknown[]; params: Record<string, unknown> }> = []
// A small server: one save for each request id, and the saved answer before a waiting count's hold (routes/inventory.ts).
let server: null | { saved: Set<unknown>; waits: boolean; lose: boolean } = null
let oldRoad = false
const singles: unknown[] = []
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
        commitFastStockIn: async (lines: Wire[], settled: (value: unknown) => void, options: { session: unknown }) => {
          if (oldRoad) return null
          commits.push({ lines: structuredClone(lines), session: options.session })
          const results = lines.map(item => {
            const id = item.body.client_request_id
            if (server && !server.saved.has(id)) {
              if (server.waits) return { ok: false, key: item.key, code: 'inventory_check_count_pending', error: 'held' }
              server.saved.add(id)
              figure += Number(item.body.quantity)
            }
            return refusal ? { ok: false, key: item.key, ...refusalFor(item), } : { ok: true, key: item.key }
          })
          if (server?.lose) { server.lose = false; throw Object.assign(new Error('Network lost'), { code: 'network' }) }
          settled(results.map((result, index) => ({ index, result })))
          return results
        },
        adjustStock: async (body: Record<string, unknown>) => { singles.push(body); return {} },
      },
      'api/productReadTransport.ts': {
        getProductsByIds: async (ids: unknown[], params: Record<string, unknown>) => {
          reads.push({ ids, params })
          if (unreadable) throw new Error('offline')
          return { items: ids.filter(id => !gone.has(Number(id))).map(id => ({ id: Number(id), branch_stock: [{ branch_id: 1, quantity: figure }] })) }
        },
      },
      'api/methods.ts': { getProductFilters: async () => ({ brands: [] }), searchProducts: async () => ({ items: [], total: 0 }) },
      'api/productSearchIndex.ts': { useProductSearchIndex: () => 0 },
      // Like the real form, it closes itself once Save has been taken.
      'components/products/forms/ProductForm.tsx': { default: (props: { onSave: (payload: Record<string, unknown>) => unknown; onClose: () => void }) => { if (!forms.length) forms.push(async (payload) => { await props.onSave(payload); props.onClose() }); return null } },
      'api/productWriteTransport.ts': { createProduct: async (payload: Record<string, unknown>) => { created.push(payload); return { id: 501 } } },
      // The device's ledger of sent creates (its own tests cover it): it needs a signed-in session this page does not have.
      'utils/receivingProductAttempt.ts': {
        registerReceivingProductAttempt: async () => {}, finishReceivingProductAttempt: async () => {}, assertReceivingProductAttemptDispatch() {}, overlayReceivingProductAttempts() {},
        reserveReceivingProductAttempt: async (_actor: unknown, _request: unknown, payload: unknown) => ({ bodyJson: JSON.stringify(payload) }),
      },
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

  // ---- a kept line whose branch figure changed: confirmed or removed before it is sent
  const handed = (over: Record<string, unknown> = {}) => ({ product, quantity: 5, batchId: 11, mode: 'add', reason: 'Found behind the shelf', ...over })
  const sentence = (from: number, to: number) => en.stock_changed_since_entry.replace('{from}', String(from)).replace('{to}', String(to))
  const reviewText = (float: MountedSurface) => float.find(node => node.getAttribute('data-stock-session-review') !== null, 'the review').textContent
  const asked = (float: MountedSurface) => float.findAll(node => node.getAttribute('data-stock-changed') !== null).map(node => node.textContent)
  const answer = (float: MountedSurface, label: string) => float.click(float.find(node => node.tagName === 'BUTTON' && node.textContent === label && node.parentElement?.getAttribute('data-stock-changed') != null, `${label} of the changed line`))
  const toReview = async (float: MountedSurface) => { if (float.findAll(node => node.getAttribute('data-stock-session-review') !== null).length === 0) await press(float, 'Next') }
  const complete = async (float: MountedSurface) => { await toReview(float); const before = reads.length; await press(float, 'Complete Session'); await float.waitFor(() => reads.length > before || commits.length > 0, 'the answer') }
  /** A draft with +5 entered while the branch held 6, closed, then opened again. */
  const keptDraft = async (): Promise<MountedSurface> => {
    localStorage.clear(); commits.length = 0; reads.length = 0; notices.length = 0; refusal = null; server = null; unreadable = false; oldRoad = false; figure = 6
    const first = await open({ initialMode: 'add', initialLines: [handed()] })
    await first.waitFor(() => items(first).length === 1 && reads.length === 1, 'the line, looked at once')
    await first.unmount()
    reads.length = 0
    return open({})
  }
  {
    // Unchanged: nothing is shown and nothing extra is asked.
    const float = await keptDraft()
    await float.waitFor(() => reads.length === 1, 'read when the draft opens')
    assert.deepEqual([reads[0].ids, reads[0].params.surface, reads[0].params.include], [[7], 'inventory', 'branch_stock'])
    await press(float, 'Next')
    await float.waitFor(() => reads.length === 2, 'read when Review opens')
    assert.deepEqual(asked(float), [])
    await complete(float)
    await float.waitFor(() => commits.length === 1, 'the request')
    assert.equal(reads.length, 3, 'read when Complete is pressed, one call each time')
    await float.unmount()
  }
  {
    // Approved to 11 meanwhile: no request before the confirmation; removed, nothing is sent.
    const float = await keptDraft()
    figure = 11
    await toReview(float)
    await float.waitFor(() => asked(float).length === 1, 'the changed figure')
    assert.match(asked(float)[0], new RegExp(sentence(6, 11)))
    assert.match(reviewText(float), /11.*→.*16/)
    await complete(float)
    await float.waitFor(() => notices.includes(sentence(6, 11)), 'told why')
    assert.equal(commits.length, 0)
    await answer(float, 'Remove')
    assert.deepEqual([items(float).length, commits.length], [0, 0])
    await float.unmount()
  }
  {
    // Confirmed: one request, 11 to 16. The mark and the confirmed figure are in the saved draft.
    let float = await keptDraft()
    figure = 11
    await toReview(float)
    await float.waitFor(() => asked(float).length === 1, 'the changed figure')
    await float.unmount()
    unreadable = true
    float = await open({})
    await toReview(float)
    assert.equal(asked(float).length, 1, 'the mark survives a reload')
    unreadable = false
    await answer(float, 'Confirm')
    assert.deepEqual(asked(float), [])
    assert.match(reviewText(float), /11.*→.*16/)
    await float.unmount()
    float = await open({})
    await toReview(float)
    assert.deepEqual([asked(float), /11.*→.*16/.test(reviewText(float))], [[], true], 'the new figure is the line’s own')
    await complete(float)
    await float.waitFor(() => commits.length === 1, 'the request')
    assert.deepEqual([commits.length, commits[0].lines.length, commits[0].lines[0].body.quantity], [1, 1, 5])
    await float.unmount()
  }
  {
    // Changed between Review and Complete, and again after the confirmation.
    const float = await keptDraft()
    await press(float, 'Next')
    await float.waitFor(() => reads.length === 2, 'the review')
    figure = 11
    await complete(float)
    await float.waitFor(() => asked(float).length === 1, 'asked at Complete')
    await answer(float, 'Confirm')
    figure = 12
    await complete(float)
    await float.waitFor(() => asked(float).length === 1, 'asked again')
    assert.match(asked(float)[0], new RegExp(sentence(11, 12)))
    assert.equal(commits.length, 0)
    await answer(float, 'Confirm')
    await complete(float)
    await float.waitFor(() => commits.length === 1, 'the request')
    await float.unmount()
  }
  {
    // Figures that cannot be read: the line is not sent, and says why.
    const float = await keptDraft()
    await float.waitFor(() => reads.length === 1, 'the first read')
    unreadable = true
    await complete(float)
    await float.waitFor(() => items(float)[0]?.includes(en.inventory_products_load_failed) === true, 'the sentence on the line')
    assert.equal(commits.length, 0)
    unreadable = false
    await complete(float)
    await float.waitFor(() => commits.length === 1, 'sent once it can be read')
    await float.unmount()
  }
  {
    // One product is no longer listed: only its line is held and says so, the other is saved.
    localStorage.clear(); commits.length = 0; reads.length = 0; notices.length = 0; figure = 6; gone.add(8)
    const second = { ...product, id: 8, name: 'Toner 100ml', barcode: '8850002' }
    const float = await open({ initialMode: 'add', initialLines: [handed(), handed({ product: second })] })
    await float.waitFor(() => items(float).length === 2 && reads.length === 1, 'two lines')
    await complete(float)
    await float.waitFor(() => commits.length === 1 && notices.includes(en.stock_session_partial.replace('{n}', '1')), 'one saved, one held')
    assert.deepEqual(commits[0].lines.map(line => line.body.productId), [7])
    assert.deepEqual(items(float).map(text => text.includes(en.inventory_products_load_failed)), [false, true])
    gone.clear()
    await float.unmount()
  }
  {
    // A line handed over without its branch figure: nothing is said to have changed, and the review shows the figure read.
    localStorage.clear(); commits.length = 0; reads.length = 0; notices.length = 0; figure = 11
    const float = await open({ initialMode: 'add', initialLines: [handed({ product: { id: 7, name: 'Serum 30ml' } })] })
    await float.waitFor(() => items(float).length === 1 && reads.length === 1, 'the line')
    await toReview(float)
    await float.waitFor(() => /11.*→.*16/.test(reviewText(float)), 'the figure read')
    assert.deepEqual(asked(float), [])
    figure = 12
    await complete(float)
    await float.waitFor(() => asked(float).length === 1, 'a later change is asked about')
    assert.match(asked(float)[0], new RegExp(sentence(11, 12)))
    assert.equal(commits.length, 0)
    await float.unmount()
  }
  {
    // A saved line whose answer was lost, then a count waits: asked about the figure, confirmed, and it ends as saved.
    localStorage.clear(); commits.length = 0; reads.length = 0; figure = 6
    server = { saved: new Set(), waits: false, lose: true }
    const float = await open({ initialMode: 'add', initialLines: [handed()] })
    await float.waitFor(() => items(float).length === 1 && reads.length === 1, 'the line')
    await complete(float)
    await float.waitFor(() => commits.length === 1 && float.text().includes('Network lost'), 'the lost answer')
    server.waits = true
    await toReview(float)
    await float.waitFor(() => asked(float).length === 1, 'its own 5 units')
    await answer(float, 'Confirm')
    notices.length = 0
    await complete(float)
    await float.waitFor(() => commits.length === 2 && notices.includes(en.stock_session_completed.replace('{count}', '1')), 'saved')
    assert.deepEqual([figure, commits[1].lines[0].body.client_request_id], [11, commits[0].lines[0].body.client_request_id])
    assert.doesNotMatch(float.text(), new RegExp(en.inventoryCheckCountPending))
    server = null
    await float.unmount()
  }
  {
    // On the old road (the batched route answers 404) a line that is only to be removed still counts as not saved.
    localStorage.clear(); commits.length = 0; reads.length = 0; notices.length = 0; figure = 6; singles.length = 0
    const second = { ...product, id: 8, name: 'Toner 100ml', barcode: '8850002' }
    refusal = { code: '', error: '' }
    refusalFor = (item) => (item.body.productId === 8 ? { code: 'inventory_check_count_pending', error: 'held' } : { code: 'stock_request_in_flight', error: 'busy' })
    const float = await open({ initialMode: 'add', initialLines: [handed(), handed({ product: second })] })
    await float.waitFor(() => items(float).length === 2, 'two lines')
    await complete(float)
    await float.waitFor(() => commits.length === 1 && float.text().includes(en.inventoryCheckCountPending), 'one held, one to try again')
    refusal = null; oldRoad = true; notices.length = 0
    await complete(float)
    await float.waitFor(() => singles.length === 1 && notices.length === 2, 'the other line saved')
    assert.deepEqual(notices, [en.stock_session_completed.replace('{count}', '1'), en.stock_session_partial.replace('{n}', '1')])
    assert.equal(items(float).length, 2, 'the session is not closed')
    oldRoad = false
    await float.unmount()
  }
  {
    // A session without such a line makes no read.
    localStorage.clear(); reads.length = 0
    const float = await open({ initialMode: 'remove', initialLines: [handed({ mode: 'remove', quantity: 1, savedReason: 'Missing' })] })
    await float.waitFor(() => items(float).length === 1, 'the removal')
    await toReview(float)
    assert.equal(reads.length, 0)
    await float.unmount()
  }
  console.log('PASS a kept line is confirmed against the branch figure before it is sent')

  {
    // "Add product" by the same person: the product alone. No date, no units and no cost are asked or sent.
    localStorage.clear(); commits.length = 0; forms.length = 0; created.length = 0; notices.length = 0
    const float = await open({ initialMode: 'add' })
    const search = () => float.find(node => node.tagName === 'INPUT' && node.getAttribute('aria-label') === (en.stock_session_search ?? 'Product or barcode'), 'the product search')
    await float.type(search(), 'Lip balm')
    const createRow = () => float.findAll(node => node.tagName === 'BUTTON' && node.getAttribute('role') === 'option' && node.textContent.startsWith('Create'))
    await float.waitFor(() => createRow().length === 1, 'the + Create row')
    await float.click(createRow()[0])
    await float.waitFor(() => forms.length === 1, 'the product form')
    await act(async () => { await forms[0]({ name: 'Lip balm', barcode: '', selling_price_usd: 4, wholesale_price_usd: 3, stock_quantity: 0 }) })
    await float.waitFor(() => float.text().includes(en.stock_units_by_cost_editor), 'who adds the units')
    assert.deepEqual(inputs(float), [], 'no quantity, date, cost or note is asked')
    assert.doesNotMatch(float.text(), /No received date here/)
    await press(float, 'Add')
    assert.equal(items(float).length, 1, float.text())
    await toReview(float)
    await press(float, 'Complete Session')
    await float.waitFor(() => created.length === 1 && notices.length > 0, 'the product is made')
    const sent = created[0]
    assert.deepEqual([sent.stock_quantity, sent.selling_price_usd, sent.wholesale_price_usd, Number(sent.branch_id)], [0, 4, 3, 1], 'the form\'s own prices, no units')
    assert.ok(!Object.keys(sent).some(key => /cost|received_date/.test(key)), JSON.stringify(sent))
    assert.equal(commits.length, 0, 'nothing is received')
    assert.deepEqual(notices, [en.stock_session_completed.replace('{count}', '1')])
    await float.unmount()
  }
  console.log('PASS a new product by such a person is made alone: no units, no date, no cost')
} finally {
  await harness.close()
  MemoryNode.prototype.getClientRects = rects
}
