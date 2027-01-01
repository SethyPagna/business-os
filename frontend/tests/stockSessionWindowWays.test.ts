// The window of one product must never hold a session: sent lines, another window over it, or an untouched product (reader of 30 Dec 2026).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { scopedWorkDraftKey } from '../src/utils/workDrafts.ts'
import { stockSessionParkedMode } from '../src/utils/stockSessionBusy.ts'
import { normalizeStockSessionDraft } from '../src/utils/stockSessionDraft.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const harness = await createHarness()
const admin = { id: 3, username: 'fixture', role_code: 'admin' }
const product = (id: number) => ({ id, name: `Serum ${id}`, barcode: `885000${id}`, cost_price_usd: 4, selling_price_usd: 9, wholesale_price_usd: 7, stock_quantity: 6, branch_stock: [{ branch_id: 1, quantity: 6 }] })
let closed = 0
async function mount(props: Record<string, unknown> = {}): Promise<MountedSurface> {
  const float = await harness.mount({
    component: 'components/inventory/FastStockInModal.tsx',
    props: { tr: (key: string, fallback?: string) => en[key] ?? fallback ?? key, notify() {}, onClose() { closed += 1 }, onDone() {}, branchOptions: [{ value: '1', label: 'Main branch' }, { value: '2', label: 'Store room' }], defaultBranchId: '1', initialMode: 'add', ...props },
    app: { user: admin, t: (key: string) => key, can: () => true, notify() {}, usdSymbol: '$', exchangeRate: 4100 },
    doubles: {
      'api/batchesTransport.ts': { getProductBatches: async () => ({ batches: [] }) },
      'api/inventoryWriteTransport.ts': { getInventoryReasons: async () => ({}), isDeferredStockInResult: () => false, commitFastStockIn: async () => [] } as never,
      'api/methods.ts': { getProductFilters: async () => ({ brands: [] }), searchProducts: async () => ({ items: [], total: 0 }) } as never,
      'api/productSearchIndex.ts': { useProductSearchIndex: () => 0 } as never,
    },
  })
  await float.settle()
  return float
}
const windows = (float: MountedSurface) => float.findAll((node) => node.hasAttribute('data-stock-session-line'))
const crosses = (float: MountedSurface): MemoryNode[] => float.findAll((node) => node.tagName === 'BUTTON' && /\bwindow-close\b/.test(String(propsOf(node).className)))
const signedIn = () => { localStorage.clear(); localStorage.setItem('businessos_user', JSON.stringify(admin)); localStorage.setItem('businessos_read_session', 'synthetic-session') }
const line = (id: number, status: string) => ({ key: `k${id}`, requestId: `stockline-000${id}`, product: product(id), productName: `Serum ${id}`, mode: 'add', quantity: 2, freeQuantity: 0, unitCost: '4', sellingPrice: '9', freeGoods: false, expiryDate: '', batchChoice: 'new', batchLabel: '', savedReason: '', reason: '', conditionTag: '', createdProduct: false, status, detail: '' })
const halfSent = {
  version: 2, sessionId: 77, mode: 'add', step: 'items', brand: '', branchId: '1', receivedDate: '2026-12-30', supplier: { supplierId: null, supplierName: 'Glow' }, paymentStatus: 'paid', creditDueDate: '', paidAmount: '',
  query: '', picked: null, quantity: '1', unitCost: '', sellingPrice: '', expiryDate: '', reason: '', savedReason: '', conditionTag: '', batchChoice: 'new', createPayload: null, createRequestId: '', scannedBarcode: '', createdProductIds: [],
  lines: [line(1, 'saved'), line(2, 'error')],
  receivingSubmissions: { requests: { k2: { key: 'k2', wire: 'receive', body: { clientRequestId: 'stockline-0002', productId: 2, branchId: 1, quantity: 2 } } }, products: {}, productOutcomes: {}, unknown: [] },
}

try {
  {
    signedIn()
    localStorage.setItem(scopedWorkDraftKey('fast_stockin'), JSON.stringify({ at: Date.now(), data: halfSent }))
    for (const props of [{ initialProduct: product(9) }, {}]) {
      const float = await mount(props)
      assert.equal(windows(float).length, 0, 'sent lines hold the session: no locked window stands over its buttons')
      assert.ok(float.text().includes('Serum 2'), 'the line that was not saved is there')
      assert.notEqual(propsOf(float.button(en.next)).disabled, true, 'and Next can be pressed')
      await float.unmount()
    }
    console.log('PASS a half-sent session opens on its own buttons, with or without a product')
  }
  {
    signedIn()
    const float = await mount({ initialProduct: product(9) })
    assert.equal(windows(float).length, 1, 'control: an ordinary session opens the window')
    assert.match(windows(float)[0].textContent, /Main branch · Stock 6/, 'with several branches the stock says whose it is')
    await float.click(crosses(float).at(-1)!); await float.settle()
    assert.equal(windows(float).length, 0)
    closed = 0
    await float.click(crosses(float).at(-1)!); await float.settle()
    assert.deepEqual([float.findAll((node) => node.getAttribute('data-unsaved-actions') !== null).length, closed], [0, 1], 'nothing was typed, so nothing is asked')
    await float.unmount()
    console.log('PASS an untouched product leaves no unsaved work behind')
  }
  {
    signedIn()
    const dates = async (float: MountedSurface): Promise<number> => {
      await float.click(float.find((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-expanded') === 'false' && node.textContent.startsWith(en.more), 'More'))
      return float.findAll((node) => node.tagName === 'INPUT' && node.getAttribute('aria-label') === en.received_date && Boolean(windows(float)[0]?.contains(node))).length
    }
    const alone = await mount({ initialProduct: product(9) })
    assert.deepEqual([await dates(alone), windows(alone)[0].querySelectorAll('[role="radio"]').length], [1, 3], 'an empty session: the delivery date and the three modes stand in the window')
    await alone.unmount()
    signedIn()
    localStorage.setItem(scopedWorkDraftKey('fast_stockin'), JSON.stringify({ at: Date.now(), data: { ...halfSent, lines: [line(3, 'queued')], receivingSubmissions: undefined } }))
    const second = await mount({ initialProduct: product(9) })
    assert.deepEqual([await dates(second), windows(second)[0].querySelectorAll('[role="radio"]').length], [0, 0], 'the date of another new delivery in the list is not changed from the window of this product, nor is the mode')
    await second.unmount()
    localStorage.setItem(scopedWorkDraftKey('fast_stockin'), JSON.stringify({ at: Date.now(), data: { ...halfSent, mode: 'remove', lines: [] } }))
    assert.equal(stockSessionParkedMode(), 'remove', 'a parked removal opens as a removal')
    localStorage.clear()
    assert.equal(stockSessionParkedMode(), 'add')
    console.log('PASS the date and the mode are offered only while they are this product\'s alone')
  }
  {
    signedIn()
    const key = scopedWorkDraftKey('fast_stockin'), stored = () => { const raw = JSON.parse(String(localStorage.getItem(key))); return raw.data ?? raw }
    localStorage.setItem(key, JSON.stringify({ at: Date.now(), data: { ...halfSent, lines: [line(3, 'queued'), line(4, 'queued')], receivingSubmissions: undefined } }))
    const quantity = (float: MountedSurface) => float.find((node) => node.tagName === 'INPUT' && node.getAttribute('aria-label') === en.stock_line_qty, 'the quantity')
    const first = await mount()
    await first.click(first.find((node) => node.tagName === 'BUTTON' && node.textContent.includes('Serum 4') && !windows(first).length, 'the line of Serum 4')); await first.settle()
    await first.type(quantity(first), '7')
    await first.unmount()
    assert.equal(stored().editingKey, 'k4', 'the draft says which line is being corrected')
    const again = await mount()
    assert.equal(String(propsOf(quantity(again)).value), '7', 'after a reload the correction is still there')
    await again.click(again.find((node) => node.tagName === 'BUTTON' && /btn-primary/.test(node.className) && node.textContent === en.save && windows(again)[0].contains(node), 'Save')); await again.settle()
    await again.unmount()
    assert.deepEqual(stored().lines.map((entry: { key: string; quantity: number }) => [entry.key, entry.quantity]), [['k3', 2], ['k4', 7]], 'and it is saved into its own line, not beside it')
    assert.equal(stored().editingKey, undefined)
    localStorage.setItem(key, JSON.stringify({ at: Date.now(), data: { ...halfSent, lines: [line(3, 'queued')], editingKey: 'k3', picked: product(3), quantity: '9', receivingSubmissions: undefined } }))
    const other = await mount({ initialProduct: product(9) })
    assert.equal(windows(other)[0].getAttribute('aria-label'), 'Serum 9')
    await other.click(other.find((node) => node.tagName === 'BUTTON' && /btn-primary/.test(node.className) && node.textContent === en.add && windows(other)[0].contains(node), 'Add, not Save')); await other.settle()
    await other.unmount()
    assert.deepEqual(stored().lines.map((entry: { product: { id: number }; quantity: number }) => [Number(entry.product.id), entry.quantity]).sort(), [[3, 2], [9, 1]], 'a session opened with another product never writes over the line that was open')
    console.log('PASS a correction of a listed line survives a reload')
  }
  {
    // Owner, 2 Jan 2027: a product opened by itself shows one window, not its own over a session's.
    const shown = (nodes: MemoryNode[]) => nodes.filter((node) => { for (let at: MemoryNode | null = node; at; at = at.parentNode as MemoryNode | null) if (at.nodeType === 1 && /(^| )hidden( |$)/.test(String(propsOf(at)?.className || ''))) return false; return true })
    const prompts = (float: MountedSurface) => float.findAll((node) => node.getAttribute('data-unsaved-actions') !== null).length
    const open = async () => { signedIn(); closed = 0; return mount({ initialProduct: product(9), oneProduct: true, initialHeader: { supplier: { supplierId: null, supplierName: 'Glow' } } }) }
    const untouched = await open()
    assert.deepEqual([windows(untouched).length, shown(crosses(untouched)).length], [1, 1], 'one window, one close button')
    await untouched.click(shown(crosses(untouched))[0]); await untouched.settle()
    assert.deepEqual([closed, prompts(untouched)], [1, 0], 'closing it closes everything, and nothing was typed, so nothing is asked')
    await untouched.unmount()
    const typed = await open()
    await typed.type(typed.find((node) => node.tagName === 'INPUT' && node.getAttribute('aria-label') === en.stock_line_qty, 'the quantity'), '5')
    await typed.click(shown(crosses(typed))[0]); await typed.settle()
    assert.deepEqual([closed, prompts(typed)], [0, 1], 'something was typed, so it asks first')
    await typed.unmount()
    const added = await open()
    await added.click(added.find((node) => node.tagName === 'BUTTON' && /btn-primary/.test(node.className) && node.textContent === en.next && windows(added)[0].contains(node), 'Next in the product window')); await added.settle()
    assert.deepEqual([windows(added).length, shown(crosses(added)).length, closed], [0, 1, 0], 'the product window gives way to the one session window')
    assert.ok(added.text().includes(en.items_total), 'on its next step, the payment')
    await added.unmount()
    signedIn()
    localStorage.setItem(scopedWorkDraftKey('fast_stockin'), JSON.stringify({ at: Date.now(), data: { ...halfSent, lines: [line(3, 'queued')], receivingSubmissions: undefined } }))
    const queued = await mount({ initialProduct: product(9), oneProduct: true })
    assert.equal(shown(crosses(queued)).length, 2, 'a session that already holds products stays in sight')
    await queued.unmount()
    console.log('PASS a product opened by itself shows one window')
  }
  {
    const old = normalizeStockSessionDraft({ ...halfSent, lines: [], picked: product(9), query: 'Serum 9' }, () => 'stockline-0009')
    assert.equal(old?.wholesalePrice, '7', 'a draft of the page before takes the wholesale price of its product')
    assert.equal(normalizeStockSessionDraft({ ...halfSent, lines: [], picked: product(9), wholesalePrice: '' }, () => 'stockline-0009')?.wholesalePrice, '', 'a cleared one stays cleared')
    const made = { name: 'New serum', wholesale_price_usd: 5 }
    const held = normalizeStockSessionDraft({ ...halfSent, lines: [{ ...line(4, 'queued'), product: { id: '', name: 'New serum' }, createPayload: made }, line(5, 'queued')], picked: { id: '', name: 'New serum' }, createPayload: made }, () => 'stockline-0009')
    assert.deepEqual([held?.wholesalePrice, ...(held?.lines.map((entry) => entry.wholesalePrice) || [])], ['5', '5', ''], 'a new product parked by the page before keeps the wholesale price of its form; an existing one sends no change')
    const entry = readFileSync(new URL('../src/components/stock-session/StockSessionLineEntry.tsx', import.meta.url), 'utf8'), host = readFileSync(new URL('../src/components/inventory/FastStockInModal.tsx', import.meta.url), 'utf8')
    assert.match(entry, /closeDisabled=\{busy \|\| covered\}/); assert.match(host, /covered=\{reasonsOpen\}/, 'Escape over the reasons manager does not close the product under it')
    console.log('PASS older drafts and the reasons manager')
  }
} finally {
  await harness.close()
}
