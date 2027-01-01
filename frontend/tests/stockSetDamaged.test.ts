// The real stock window: a Set on a product with damaged pieces shows the damaged number beside "Set to", and sends the
// change of it as its own step before the Set (owner, 1 Jan 2027). The Worker's answers to those requests are proved in
// cloudflare/scripts/test-set-damaged-pure.cjs.
// Run: node tests/stockSetDamaged.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { reasonsDouble, chooseReason } from './stockReasonPick.ts'
import { propsOf } from './mountedComponentHarness.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const product = { id: 7, name: 'Serum 30ml', barcode: '8850001', stock_quantity: 9, branch_stock: [{ branch_id: 1, quantity: 9 }] }
// The window opens on the newest date: lot 11.
const lot = (id: number, quantity: number) => ({ id, quantity, received_at: `2026-09-${id === 11 ? 20 : 5}T03:00:00.000Z`, lot_code: `lot-${id}`, batch_number: 1 })
const damaged = (id: number, batch_id: number, quantity_remaining: number) => ({ id, branch_id: 1, batch_id, return_id: null, quantity_remaining, reason: 'Box', created_at: '2026-10-01', condition_tag: 'damaged' })

const rects = MemoryNode.prototype.getClientRects
MemoryNode.prototype.getClientRects = function (): unknown[] { return this.isConnected ? [{}] : [] }
const harness = await createHarness()
type Wire = { key: string; wire: string; body: Record<string, unknown> }
const commits: Wire[][] = [], notices: string[] = []
let held: unknown[] = []
let failStep = false

async function open(): Promise<MountedSurface> {
  return harness.mount({
    component: 'components/inventory/FastStockInModal.tsx',
    props: { initialMode: 'set', initialProduct: product, tr: (key: string, fallback?: string) => en[key] ?? fallback ?? key, notify: (text: string) => { notices.push(text) }, onClose() {}, onDone() {}, branchOptions: [{ value: '1', label: 'Main' }], initialBranchId: 1 },
    app: { user: { id: 3, username: 'fixture', role_code: 'admin' }, t: (key: string) => key, can: () => true, notify() {}, usdSymbol: '$', exchangeRate: 4100 },
    doubles: {
      ...reasonsDouble,
      'api/batchesTransport.ts': { getProductBatches: async () => ({ batches: [lot(11, 6), lot(12, 3)] }) },
      'api/damagedLotsTransport.ts': { getDamagedLots: async () => ({ lots: held }), disposeTaggedLot: async () => ({}), restoreTaggedLot: async () => ({}) },
      'api/inventoryWriteTransport.ts': {
        isDeferredStockInResult: () => false,
        commitFastStockIn: async (lines: Wire[], settled: (value: unknown) => void) => {
          commits.push(structuredClone(lines))
          const results = lines.map((entry) => failStep && /#held/.test(entry.key) ? { ok: false, key: entry.key, error: 'Held changed' } : { ok: true, key: entry.key })
          settled(results.map((result, index) => ({ index, result })))
          return results
        },
      },
      'api/methods.ts': { getProductFilters: async () => ({ brands: [] }), searchProducts: async () => ({ items: [], total: 0 }) },
      'api/productSearchIndex.ts': { useProductSearchIndex: () => 0 },
    },
  })
}

const amount = (float: MountedSurface, label: string) => float.find((node) => node.tagName === 'INPUT' && node.getAttribute('aria-label') === label, label)
const has = (float: MountedSurface, label: string) => float.findAll((node) => node.tagName === 'INPUT' && node.getAttribute('aria-label') === label).length
const note = (float: MountedSurface) => float.find((node) => node.tagName === 'INPUT' && propsOf(node).placeholder === 'What happened?', 'the note')
const press = (float: MountedSurface, label: string) => float.click(label === 'Add' ? float.find((node) => node.tagName === 'BUTTON' && /btn-primary/.test(node.className) && node.textContent === label, label) : float.button(label))
const items = (float: MountedSurface) => float.findAll((node) => node.tagName === 'LI' && node.parentElement?.parentElement?.getAttribute('aria-label') === 'Items').map((node) => node.textContent)
const chosen = (float: MountedSurface) => float.findAll((node) => node.tagName === 'BUTTON' && propsOf(node)['aria-pressed'] === true && /Thrown away|Back to stock/.test(node.textContent)).map((node) => node.textContent)

try {
  {
    // No damaged pieces: the window is as it was, with no empty field.
    localStorage.clear(); held = []
    const float = await open()
    await float.waitFor(() => float.text().includes('· 6'), 'the received date')
    assert.deepEqual([has(float, 'Set to'), has(float, 'damaged'), has(float, 'Good, set to')], [1, 0, 0])
    await float.unmount()
  }
  {
    localStorage.clear(); held = [damaged(1, 11, 2), damaged(2, 12, 1)]
    const float = await open()
    await float.waitFor(() => has(float, 'damaged') === 1, 'the damaged figure')
    assert.equal(propsOf(amount(float, 'damaged')).value, '3', 'it opens on the number held')
    await float.type(amount(float, 'Good, set to'), '5')
    await float.type(amount(float, 'damaged'), '1')
    await float.type(note(float), 'Counted on the shelf')
    await press(float, 'Add')
    assert.equal(items(float).length, 0, 'fewer damaged, and nothing chosen: refused')
    assert.equal(notices.at(-1), 'damaged: choose Thrown away or Back to stock.')
    await float.click(float.button('Thrown away'))
    assert.deepEqual(chosen(float), ['Thrown away'])
    await float.type(amount(float, 'damaged'), '')
    await press(float, 'Add')
    assert.equal(items(float).length, 0, 'an empty figure is refused')
    await float.type(amount(float, 'damaged'), '1')
    await press(float, 'Add')
    assert.equal(items(float).length, 0, 'the date goes down, so a reason is asked as on any lower Set')
    await chooseReason(float, 'Broken')
    await press(float, 'Add')
    assert.equal(items(float).length, 1, float.text())
    assert.match(items(float)[0], /= 5.*damaged 3 → 1 \(Thrown away\)/)
    await press(float, 'Next')
    assert.match(float.find((node) => node.getAttribute('data-stock-session-review') !== null, 'the review').textContent, /damaged3→1\(Thrown away\)/)
    await press(float, 'Complete Session')
    await float.waitFor(() => commits.length === 1, 'the request')
    const [step, set] = commits[0]
    assert.deepEqual([commits[0].length, step.wire, step.body.action, step.body.quantity, step.body.conditionTag, step.body.reason, step.body.branchId], [2, 'tagged', 'dispose', 2, 'damaged', 'Counted on the shelf', 1])
    assert.deepEqual([set.wire, set.body.type, set.body.quantity, set.body.batchId, set.body.expectedLotQuantity, set.body.conditionTag], ['adjust', 'set', 5, 11, 6, undefined], 'thrown-away pieces never were on the date')
    await float.unmount()
  }
  {
    // More damaged: the pieces leave the date first, and the Set expects the date without them.
    localStorage.clear(); commits.length = 0; held = [damaged(1, 11, 2)]
    const float = await open()
    await float.waitFor(() => has(float, 'damaged') === 1, 'the damaged figure')
    await float.type(amount(float, 'Good, set to'), '4')
    await float.type(amount(float, 'damaged'), '9')
    await float.type(note(float), 'Found broken')
    await press(float, 'Add')
    assert.equal(notices.at(-1), 'damaged: this date has only 6 to add.')
    await float.type(amount(float, 'damaged'), '4')
    await press(float, 'Add')
    assert.equal(items(float).length, 1, float.text())
    await press(float, 'Next')
    failStep = true
    await press(float, 'Complete Session')
    await float.waitFor(() => commits.length === 1, 'the request')
    const [step, set] = commits[0]
    assert.deepEqual([step.wire, step.body.type, step.body.quantity, step.body.batchId, step.body.conditionTag], ['adjust', 'remove', 2, 11, 'damaged'])
    assert.deepEqual([set.body.quantity, set.body.expectedLotQuantity], [4, 4])
    assert.notEqual(step.body.client_request_id, set.body.client_request_id)
    await float.waitFor(() => float.text().includes('Held changed'), 'the failed step is said on the item')
    assert.equal(float.text().includes('Received 1 stock-in'), false)
    failStep = false
    await float.unmount()
  }
  console.log('PASS the damaged number beside "Set to": shown only when pieces are held, refused when unclear, sent as its own step before the Set, and a failed step leaves the item unsaved')
} finally {
  MemoryNode.prototype.getClientRects = rects
  await harness.close()
}
