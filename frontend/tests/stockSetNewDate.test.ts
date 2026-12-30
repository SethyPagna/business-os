// Set to a higher figure names the received date the units go to: one that exists, or a new one with its cost and supplier from a person who may add stock with cost
// (owner, A258 and A263, 27 Dec 2026). A person without that right never sees a cost here and is never asked for one.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, propsOf, type MountedSurface } from './mountedComponentHarness.ts'
import { buildStockLineRequest, normalizeStockSessionDraft, reviewStockLine, sessionItemsTotal, type StockSessionLine } from '../src/utils/stockSessionDraft.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const product = { id: 7, name: 'Serum 30ml', barcode: '8850001', cost_price_usd: 4, stock_quantity: 6, branch_stock: [{ branch_id: 1, quantity: 6 }] }
const line: StockSessionLine = {
  key: 'k', requestId: 'stockline-1', product, productName: product.name, mode: 'set', quantity: 8, freeQuantity: 0, unitCost: '3.5', sellingPrice: '', freeGoods: false, expiryDate: '',
  batchChoice: 'new', batchLabel: '15/10/2026', savedReason: '', reason: 'Two behind the shelf', conditionTag: '', createdProduct: false, status: 'queued', detail: '',
}
const context = { branchId: '1', receivedDate: '2026-10-15', supplier: { supplierId: 4, supplierName: 'Glow Supply' }, paymentStatus: 'paid' as const, creditDueDate: '', sessionId: 5, canEditPrice: true, reasonFor: () => '' }

// ---- what goes to the server
assert.deepEqual(buildStockLineRequest(line, context).body, {
  productId: 7, type: 'set', quantity: 8, reason: 'Two behind the shelf', branchId: 1,
  receivedDate: '2026-10-15', attribution: 'receipt', supplierId: 4, supplierName: 'Glow Supply', unitCostUsd: 3.5, paymentStatus: 'paid',
  conditionTag: undefined, sessionId: 5, client_request_id: 'stockline-1',
}, 'the figure is the branch total, the new units are a receipt with a date, a supplier and a cost')
const existing = buildStockLineRequest({ ...line, batchChoice: 11, setScope: 'lot', expectedLotQuantity: 6, unitCost: '' }, context).body as Record<string, unknown>
assert.deepEqual([existing.batchId, existing.receivedDate, existing.unitCostUsd, existing.supplierName], [11, undefined, undefined, undefined], 'control: an existing date takes no cost')
assert.equal(sessionItemsTotal([line]), 0, 'a Set has no payment step: nothing is owed to a supplier for it')
assert.equal(normalizeStockSessionDraft({ version: 2, mode: 'set', lines: [line] }, () => 'minted')?.lines[0].unitCost, '3.5', 'a saved line keeps its cost')
assert.deepEqual([reviewStockLine(line, '1').stockBefore, reviewStockLine(line, '1').stockAfter, reviewStockLine(line, '1').newUnitCost], [6, 8, 3.5])
console.log('PASS a Set with a new received date is sent as a receipt of the difference')

type Wire = { key: string; body: Record<string, unknown> }
const harness = await createHarness(), notices: string[] = []
async function open(user: Record<string, unknown>, batches: unknown[]) {
  const commits: Wire[][] = []
  window.localStorage.clear()
  window.localStorage.setItem('businessos_user', JSON.stringify(user))
  window.localStorage.setItem('businessos_read_session', 'synthetic-session')
  const float = await harness.mount({
    component: 'components/inventory/FastStockInModal.tsx',
    props: { tr: (key: string, fallback?: string) => en[key] ?? fallback ?? key, notify: (text: string) => { notices.push(text) }, onClose() {}, onDone() {}, branchOptions: [{ value: '1', label: 'Main branch' }], defaultBranchId: '1', initialMode: 'set', initialProduct: product,
      initialHeader: { branchId: '1', receivedDate: '2026-10-15', supplier: { supplierId: null, supplierName: '' } } },
    app: { user, t: (key: string) => key, can: () => true, notify() {}, usdSymbol: '$', exchangeRate: 4100 },
    doubles: {
      'api/batchesTransport.ts': { getProductBatches: async () => ({ batches }) },
      'api/inventoryWriteTransport.ts': {
        getInventoryReasons: async () => ({}), isDeferredStockInResult: () => false,
        commitFastStockIn: async (lines: Wire[], settled: (value: unknown) => void) => { commits.push(structuredClone(lines)); const results = lines.map((entry) => ({ ok: true, key: entry.key })); settled(results.map((result, index) => ({ index, result }))); return results },
      } as never,
      'api/methods.ts': { getProductFilters: async () => ({ brands: [] }), searchProducts: async () => ({ items: [], total: 0 }) } as never,
      'api/productSearchIndex.ts': { useProductSearchIndex: () => 0 } as never,
    },
  })
  await float.settle()
  return { float, commits }
}
const DATES = [{ id: 11, quantity: 6, received_at: '2026-09-12T03:00:00.000Z', lot_code: '2026-09-12', batch_number: 1 }]
const labelled = (float: MountedSurface, label: string) => float.findAll((node) => node.tagName === 'INPUT' && node.getAttribute('aria-label') === label)
const dateSelect = (float: MountedSurface) => float.find((node) => Array.isArray(propsOf(node).options) === false && node.tagName === 'BUTTON' && node.getAttribute('aria-label') === en.received_date, 'the received date')
const openDates = async (float: MountedSurface): Promise<string[]> => {
  await float.click(dateSelect(float)); await float.settle()
  return float.findAll((node) => node.getAttribute('role') === 'option').map((node) => node.textContent)
}
const press = async (float: MountedSurface, label: string) => { await float.click(float.button(label)); await float.settle() }
const row = (float: MountedSurface) => float.find((node) => node.hasAttribute('data-stock-session-line'), 'the window of the line')
const add = async (float: MountedSurface) => { await float.click(float.find((node) => node.tagName === 'BUTTON' && /btn-primary/.test(node.className) && node.textContent === en.add && row(float).contains(node), 'the Add of the window')); await float.settle() }
const admin = { id: 3, username: 'fixture', role_code: 'admin' }
// May correct stock, holds neither cost right.
const employee = { id: 4, username: 'fixture', role_code: 'staff', role_permissions: { inventory: true, products: true, product_cost_view: false, product_cost_edit: false } }

try {
  {
    const { float, commits } = await open(admin, DATES)
    const supplierMark = () => float.findAll((node) => node.getAttribute('data-required-mark') !== null && node.parentElement!.textContent === `${en.supplier}*`).length
    assert.deepEqual([labelled(float, en.cost), supplierMark()], [[], 0], 'an existing date asks no cost and no supplier')
    assert.deepEqual((await openDates(float)).length, 2, 'the existing date, and a new one')
    await float.click(float.findAll((node) => node.getAttribute('role') === 'option').at(-1)!); await float.settle()
    assert.deepEqual([labelled(float, en.cost).length, supplierMark()], [1, 2], 'a new date asks its cost and its supplier, both with the asterisk: in its window too, while the page has none')
    const red = () => float.findAll((node) => node.tagName === 'INPUT' && /ring-red|border-red/.test(String(propsOf(node).className))).map((node) => node.getAttribute('aria-label'))
    await float.type(labelled(float, en.set_to)[0], '8')
    assert.deepEqual(red(), [], 'nothing is red before Add is pressed')
    await float.type(labelled(float, en.set_to)[0], '5')
    await float.type(float.find((node) => node.getAttribute('placeholder') === en.stock_note_placeholder, 'the Note'), 'Found')
    await add(float)
    assert.equal(notices.pop(), en.stock_set_new_date_higher, 'a lower figure has no new date')
    await float.type(labelled(float, en.set_to)[0], '8')
    await add(float)
    assert.equal(notices.pop(), en.stock_receipt_supplier_required, 'without a supplier the line is not taken')
    assert.deepEqual(red(), [en.supplier, en.supplier], 'and the supplier is red, on the page and in the window')
    await float.type(float.find((node) => node.tagName === 'INPUT' && node.getAttribute('aria-label') === en.supplier, 'the supplier'), 'Glow Supply'); await float.settle()
    await float.type(labelled(float, en.cost)[0], '3.5')
    await add(float)
    await press(float, en.next)
    assert.ok(float.text().includes('$3.5'), 'the review shows the cost')
    await press(float, en.complete_session)
    const body = commits[0][0].body
    assert.deepEqual([body.type, body.quantity, body.batchId, body.receivedDate, body.attribution, body.supplierName, body.unitCostUsd, body.stock_reason], ['set', 8, undefined, '2026-10-15', 'receipt', 'Glow Supply', 3.5, undefined])
    await float.unmount()
    console.log('PASS with both rights: a new date takes cost and supplier, and only a higher figure')
  }
  {
    const { float } = await open(employee, DATES)
    assert.deepEqual((await openDates(float)).length, 1, 'only the date that exists')
    assert.deepEqual([labelled(float, en.cost).length, float.text().includes('$')], [0, false], 'no cost anywhere')
    await float.unmount()
    const none = await open(employee, [])
    await none.float.type(labelled(none.float, en.set_to)[0], '8')
    await none.float.type(none.float.find((node) => node.getAttribute('placeholder') === en.stock_note_placeholder, 'the Note'), 'Found')
    await add(none.float)
    assert.equal(none.commits.length, 0)
    assert.equal(notices.pop(), en.no_batches_for_branch, 'without any date the units cannot be placed, and nothing is sent')
    await none.float.unmount()
    console.log('PASS without the cost right: existing dates only, and no cost asked or shown')
  }
} finally { await harness.close() }
