// A line the server refused by the stock rule (no Reason, no Note, no received date): it opens again with what is missing marked and everything typed still there,
// and goes out a second time with the answer. Before, the first request was sent again and again, word for word, and the only way out was to remove the line
// (release 46). A request without a clear answer stays exactly as it was: it may have moved stock.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness } from './mountedComponentHarness.ts'
import { chooseReason, reasonButton, reasonsDouble } from './stockReasonPick.ts'
import { buildStockLineRequest, emptyStockSessionDraft, type StockSessionLine } from '../src/utils/stockSessionDraft.ts'

const actor = { id: 3, organization_id: 1, username: 'synthetic', role_code: 'admin' }
const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(actor), businessos_read_session: 'synthetic-session' } })
const { scopedWorkDraftKey } = await import('../src/utils/workDrafts.ts')
const words = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const tr = (key: string, fallback?: string) => words[key] ?? fallback ?? key
const app = { user: actor, language: 'en', t: tr, settings: {}, notify: () => {}, hasPermission: () => true, can: () => true, canAccessPage: () => true, getPermissions: () => ({}), fmtUSD: (v: number) => `$${v.toFixed(2)}`, fmtKHR: String, usdSymbol: '$', khrSymbol: '៛', exchangeRate: 4100 }
const product = (id: number, name: string) => ({ id, name, barcode: `885000${id}`, stock_quantity: 6, branch_stock: [{ branch_id: 1, quantity: 6 }] })
const line = (id: number, changes: Partial<StockSessionLine>): StockSessionLine => ({
  key: `line-${id}`, requestId: `synthetic-request-${id}`, product: product(id, `Synthetic ${id}`), productName: `Synthetic ${id}`, mode: 'remove', quantity: 2, freeQuantity: 0, unitCost: '', sellingPrice: '',
  freeGoods: false, expiryDate: '', savedReason: '', batchChoice: 11, batchLabel: '12/09/2026', expectedLotQuantity: 6, reason: '', conditionTag: '', createdProduct: false, status: 'queued', detail: '', ...changes,
})
type Sent = { key: string; body: Record<string, unknown> }
type Answer = Record<string, unknown> & { ok: boolean }

/** The window with these lines saved in it, on its last step. `pinned`: their requests went out before, as an older page wrote them. */
async function open(lines: StockSessionLine[], answers: Array<Answer[] | Error>, pinned = false) {
  const sent: Sent[][] = []
  const key = scopedWorkDraftKey('fast_stockin')
  const seed = emptyStockSessionDraft({ sessionId: 123, mode: lines[0].mode, branchId: '1', receivedDate: '2026-10-15' })
  const context = { branchId: '1', receivedDate: seed.receivedDate, supplier: seed.supplier, paymentStatus: 'paid' as const, creditDueDate: '', sessionId: 123, canEditPrice: true, reasonFor: () => '' }
  const store = (data: unknown) => window.localStorage.setItem(key, JSON.stringify({ at: Date.now(), data }))
  const draft = () => JSON.parse(window.localStorage.getItem(key) || 'null')?.data
  store({ ...seed, step: 'review', lines, ...(pinned ? { receivingSubmissions: { requests: Object.fromEntries(lines.map((entry) => [entry.key, buildStockLineRequest({ ...entry, savedReason: entry.savedReason ?? '' }, context)])), products: {}, productOutcomes: {}, unknown: [] } } : {}) })
  const props = { tr, notify: () => {}, onClose: () => {}, onDone: () => {}, branchOptions: [{ value: '1', label: 'Main branch' }], defaultBranchId: '1', brandOptions: [], canCreateProducts: false }
  const commitFastStockIn = async (requests: Sent[], settle: (answered: Array<{ index: number; result: Answer }>) => void) => {
    sent.push(structuredClone(requests))
    const answer = answers.shift()
    if (!answer) throw new Error('the page sent more often than the test expects')
    if (answer instanceof Error) throw answer
    settle(answer.map((result, index) => ({ index, result })))
    return answer
  }
  const mount = () => harness.mount({ component: 'components/inventory/FastStockInModal.tsx', props, app, doubles: {
    ...reasonsDouble,
    'api/inventoryWriteTransport.ts': { commitFastStockIn: commitFastStockIn as never },
    'api/batchesTransport.ts': { getReceivingCostPreview: (async () => ({ results: [] })) as never, getProductBatches: (async () => ({ batches: [{ id: 11, quantity: 6, received_at: '2026-09-12T03:00:00.000Z', lot_code: '2026-09-12', batch_number: 1, is_active: 1 }] })) as never },
  } })
  return { surface: await mount(), mount, sent, draft }
}
type Surface = Awaited<ReturnType<typeof open>>['surface']
const note = (surface: Surface) => surface.find((node) => node.getAttribute('placeholder') === words.stock_note_placeholder, 'the Note')
const press = async (surface: Surface, label: string) => {
  const entry = label === words.save ? surface.find((node) => node.hasAttribute('data-stock-session-line'), 'the window of the line') : undefined
  await surface.click(surface.button(label, entry)); await surface.settle()
}
const noReason: Answer = { ok: false, error: 'Choose a reason. If this page has no such choice, reload it.', code: 'stock_reason_required' }

try {
  // 1. Sent by an older page without a chosen Reason: closed before the answer, or refused there and then loaded again as the new page. That page knew no `savedReason`.
  for (const left of [{}, { status: 'error' as const, detail: String(noReason.error) }]) {
    const old: Partial<StockSessionLine> = line(1, { reason: 'Two bottles cracked', ...left })
    delete old.savedReason
    const { surface, sent, draft } = await open([old as StockSessionLine], [[noReason], [{ ok: true }]], true)
    await press(surface, words.complete_session)
    assert.equal(sent.length, 1)
    assert.equal(sent[0][0].body.stock_reason, undefined, 'the saved request goes out as it was')
    assert.ok(surface.text().includes(words.stock_reason_required), 'the answer stands at the field')
    assert.equal((note(surface) as unknown as { value: string }).value, 'Two bottles cracked', 'what was typed is still there')
    assert.deepEqual([draft().receivingSubmissions?.requests ?? {}, draft().lines[0].status], [{}, 'queued'], 'nothing was written, so the old request is let go')
    await chooseReason(surface, 'Broken')
    await press(surface, words.save)
    await press(surface, words.next)
    await press(surface, words.complete_session)
    assert.equal(sent.length, 2)
    assert.deepEqual([sent[1][0].body.stock_reason, sent[1][0].body.reason, sent[1][0].body.client_request_id], ['Broken', 'Two bottles cracked', sent[0][0].body.client_request_id], 'the same request id: sent twice, it still counts once')
    await surface.unmount()
    console.log('PASS a line refused for its Reason opens with the field marked, keeps its Note and is saved with the answer')
  }

  // 2. The page knew an old figure and took the Set for a raise; the server knows it lowers. The page asks what the server asks.
  {
    const set = line(1, { mode: 'set', quantity: 8, setScope: 'lot', reason: 'Counted twice' })
    const { surface, sent, mount } = await open([set], [[noReason], [{ ok: true }]])
    await press(surface, words.complete_session)
    assert.ok(reasonButton(surface), 'the Reason is asked although the page sees a raise')
    await surface.unmount()
    // Closed and opened again before the answer: it is still asked, and the line can still be changed.
    const again = await mount()
    await again.settle()
    if (!reasonButton(again)) { await again.click(again.find((node) => (node.getAttribute('aria-label') || '').startsWith(words.edit) , 'edit the line')); await again.settle() }
    await chooseReason(again, 'Missing')
    await press(again, words.save)
    await press(again, words.next)
    await press(again, words.complete_session)
    assert.equal(sent.at(-1)?.[0].body.stock_reason, 'Missing')
    await again.unmount()
    console.log('PASS the server\'s answer opens the field even where the page would not ask, also after the window was closed')
  }

  // 3. One line saved, one refused: the shared details stay locked, the refused line does not.
  {
    const { surface, sent } = await open([line(1, { savedReason: 'Missing', reason: 'One missing' }), line(2, { reason: 'Two missing' })], [[{ ok: true }, noReason], [{ ok: true }]], true)
    await press(surface, words.complete_session)
    await chooseReason(surface, 'Correction')
    await press(surface, words.save)
    await press(surface, words.next)
    await press(surface, words.complete_session)
    assert.deepEqual([sent.length, sent[1].map((entry) => entry.key), sent[1][0].body.stock_reason], [2, ['line-2'], 'Correction'], 'only the refused line goes out again')
    await surface.unmount()
    console.log('PASS beside a saved line the refused one can be corrected and is the only one sent again')
  }

  // 4. Controls: no clear answer, or another refusal, keeps the request as it was.
  for (const [name, answer] of [['no answer', new Error('Failed to fetch')], ['another refusal', [{ ok: false, error: 'Not enough stock', code: 'insufficient_stock' }]]] as const) {
    const { surface, sent, draft } = await open([line(1, { savedReason: 'Missing', reason: 'One missing' })], [answer as Error | Answer[], [{ ok: true }]])
    await press(surface, words.complete_session)
    assert.equal(draft().receivingSubmissions.requests['line-1'].body.stock_reason, 'Missing', `${name}: the request stays`)
    assert.equal(draft().lines[0].status, 'error', name)
    await press(surface, words.next)
    await press(surface, words.complete_session)
    assert.deepEqual(sent[1], sent[0], `${name}: and goes out again word for word`)
    await surface.unmount()
  }
  console.log('PASS control: without a clear answer the request is sent again unchanged')
} finally { await harness.close() }
