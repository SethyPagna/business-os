import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { __resetApiWriteDedupeForTests, setSyncServerUrl } from '../src/api/http.ts'
import { adjustStock, clearStock } from '../src/api/inventoryWriteTransport.ts'
import { transferStock } from '../src/api/branchTransport.ts'
import { createClientRequestId } from '../src/api/requestIds.ts'
import * as helpers from '../src/components/products/helpers/productWriteHelpers.ts'
import { runConcurrentTasks } from '../src/utils/bulkOps.ts'
import { stockKindNoteWire } from '../src/utils/stockKindNote.ts'

// Set out of stock is one request for the whole selection, repeated under the same id until the server answers. Undo / Redo
// of a branch move must change stock once per line and direction. The callbacks below are Products.tsx's own source, run
// against the real helpers and transports; only fetch is replaced, by a Worker that keeps receipts by client_request_id.

const products = readFileSync(new URL('../src/components/products/Products.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

function between(start: string, end: string): string {
  const from = products.indexOf(start)
  assert.ok(from >= 0, `Products.tsx has ${start}`)
  const to = products.indexOf(end, from)
  assert.ok(to > from, `end of ${start}`)
  return products.slice(from + start.length, to + end.length)
}

function build(source: string, scope: Record<string, unknown>): any {
  const code = ts.transpileModule(`const callback = ${source};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return new Function(...Object.keys(scope), `${code}\nreturn callback`)(...Object.values(scope))
}

const callbackSource = (name: string): string => between(`const ${name} = useCallback(`, '\n  }')
const handlerSource = (name: string): string => between(`const ${name} = `, '\n  }\n')

// --- the Worker --------------------------------------------------------------
const stock = new Map<string, number>()
const key = (productId: number, branchId: number) => `${productId}:${branchId}`
const onHand = (productId: number, branchId = 1) => stock.get(key(productId, branchId)) || 0
const receipts = new Map<string, string>()
const sent: Array<{ url: string; body: Record<string, any> }> = []
let refused = new Set<number>()
let lostAnswers = new Set<number>()
let clearAnswers: Array<[number, Record<string, unknown>]> = []

const originalFetch = globalThis.fetch
globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const body = JSON.parse(String(init?.body || '{}')) as Record<string, any>
  sent.push({ url: String(url), body })
  const productId = Number(body.productId)
  const id = String(body.client_request_id)
  assert.match(id, /^[A-Za-z0-9_-]{8,120}$/)
  if (String(url).endsWith('/api/inventory/clear')) {
    const [status, answer] = clearAnswers.shift() || [200, { success: true, changed: body.products.length, units: 0 }]
    return json(status, answer)
  }
  const canonical = JSON.stringify([String(url), productId, body.type, body.quantity, body.branchId, body.fromBranchId, body.toBranchId, body.reason, body.note])
  if (receipts.has(id)) {
    return receipts.get(id) === canonical ? json(200, { success: true, replayed: true }) : json(409, { error: 'idempotency_conflict', code: 'idempotency_conflict' })
  }
  if (refused.has(productId)) return json(409, { error: 'This product is inactive', code: 'product_inactive' })
  const quantity = Number(body.quantity)
  if (body.fromBranchId) {
    stock.set(key(productId, body.fromBranchId), onHand(productId, body.fromBranchId) - quantity)
    stock.set(key(productId, body.toBranchId), onHand(productId, body.toBranchId) + quantity)
  } else {
    stock.set(key(productId, body.branchId), onHand(productId, body.branchId) + (body.type === 'add' ? quantity : -quantity))
  }
  receipts.set(id, canonical)
  if (lostAnswers.delete(productId)) return json(500, { error: 'The answer was lost' })
  return json(200, { success: true })
}) as typeof fetch
setSyncServerUrl('https://sync.example.test')

// --- the page ----------------------------------------------------------------
const productApi = {
  adjustStock: async (payload: Record<string, unknown>) => { __resetApiWriteDedupeForTests(); return adjustStock(payload) },
  clearStock: async (payload: Record<string, unknown>) => { __resetApiWriteDedupeForTests(); return clearStock(payload) },
  transferStock: async (payload: Record<string, unknown>) => { __resetApiWriteDedupeForTests(); return transferStock(payload) },
}
const page = {
  loadProductWriteHelpers: async () => helpers,
  runConcurrentTasks,
  runProductStockMutation: <T,>(loader: () => Promise<T>) => loader(),
  productApi,
  load: async () => {},
  user: { id: 1, name: 'Tester' },
}

function changeBranchPage(failingCall = 1) {
  const sentBodies: Array<Record<string, any>> = []
  let failure: Error | null = null
  const move = build(callbackSource('moveProductsToBranch'), {
    ...page,
    productApi: { transferStockBulk: async (body: Record<string, any>) => {
      sentBodies.push(body)
      if (failure && sentBodies.length >= failingCall) { const error = failure; failure = null; throw error }
      return { success: true }
    } },
    pendingMovesRef: { current: new Map() },
    createClientRequestId,
    tr: (_key: string, fallback: string) => fallback,
    // Products 1-3 sit at branch 1, product 4 at branch 3, product 5 nowhere.
    fetchProductsByIds: async (ids: number[]) => ids.map((id) => ({ id, branch_stock: id === 5 ? [] : [{ branch_id: id === 4 ? 3 : 1, quantity: 10 }] })),
  }) as (ids: number[], branchId: number) => Promise<any>
  return { move, sentBodies, failNext: (error: Error) => { failure = error } }
}

const reset = () => { sent.length = 0; clearAnswers = [] }

function outOfStockPage(api: typeof productApi = productApi, ids: number[] = [1, 2, 3], kept = { current: new Map<string, unknown>() }, answers: unknown[] = []) {
  const rows = ids.map((id) => ({ id, stock_quantity: 10, branch_stock: [{ branch_id: 1, quantity: 10 }] }))
  const seen = { notices: [] as string[], selections: [] as number[][], refreshed: 0, forgotten: 0, pinned: new Map<number, any>() }
  const press = build(handlerSource('handleBulkOutOfStock'), {
    ...page,
    productApi: api,
    selectedVisibleIds: ids,
    selectedVisibleCount: ids.length,
    bulkActionBusy: false,
    productsById: new Map(rows.map((row) => [row.id, row])),
    tr: (_key: string, fallback: string) => fallback,
    // The person: the words the question already holds, else these.
    askStockKindNote: async (question: { initial?: unknown }) => answers.length ? answers.shift() : question.initial ?? { reason: 'Missing', note: 'Not on the shelf' },
    stockKindNoteWire,
    snapshotProductsByIds: () => JSON.parse(JSON.stringify(rows)),
    setBulkActionBusy: () => {},
    pendingClearRef: kept,
    createClientRequestId,
    pinnedEditedProductsRef: { current: seen.pinned },
    setSelectedIds: (next: Set<number>) => { seen.selections.push([...next]) },
    actionHistory: { refreshServerItems: async () => { seen.refreshed += 1 }, forgetPageActions: () => { seen.forgotten += 1 } },
    notify: (message: string) => seen.notices.push(message),
  }) as () => Promise<void>
  return { press, seen }
}

let failed = 0
async function runTest(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    reset()
    await fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

try {
  await runTest('Set out of stock is one request for the whole selection, none to /adjust', async () => {
    const { press, seen } = outOfStockPage()
    await press()
    assert.deepEqual(sent.map((request) => request.url), ['https://sync.example.test/api/inventory/clear'])
    assert.deepEqual(sent[0].body.products, [1, 2, 3].map((productId) => ({ productId, shown: 10 })))
    assert.deepEqual([sent[0].body.reason, sent[0].body.stock_reason], ['Not on the shelf', 'Missing'], 'the person\'s own words, none of the page')
    assert.deepEqual(seen.selections, [[]])
    assert.equal(seen.refreshed, 1, 'Undo comes from the server History')
    assert.equal(seen.pinned.get(1).stock_quantity, 0)
  })

  await runTest('a second press after a lost answer sends the same id; a new action sends a new one', async () => {
    const { press, seen } = outOfStockPage()
    clearAnswers = [[503, { error: 'May have been recorded', code: 'stock_request_outcome_unknown' }]]
    await press()
    assert.equal(seen.pinned.size, 0, 'nothing is shown as empty')
    assert.deepEqual(seen.selections, [], 'the selection stays')
    await press()
    await press()
    const ids = sent.map((request) => request.body.client_request_id)
    assert.equal(ids[1], ids[0])
    assert.notEqual(ids[2], ids[1])
  })

  await runTest('going back sends nothing; other words after a lost answer are a new request', async () => {
    const lost = { reason: 'Missing', note: 'Not on the shelf' }, broken = { reason: 'Broken', note: 'All cracked' }
    const { press } = outOfStockPage(productApi, [1], { current: new Map() }, [null, lost, broken])
    await press()
    assert.equal(sent.length, 0)
    clearAnswers = [[503, { error: 'May have been recorded', code: 'stock_request_outcome_unknown' }]]
    await press()
    await press()
    assert.equal(sent.length, 2)
    assert.notEqual(sent[1].body.client_request_id, sent[0].body.client_request_id, 'one id never carries two texts')
    assert.deepEqual([sent[1].body.reason, sent[1].body.stock_reason], ['All cracked', 'Broken'])
  })

  await runTest('a delivery since the question is said by name and nothing is shown as empty', async () => {
    // The transport's own 409 handling needs a browser window, so the refusal is handed to the page as it would arrive.
    const { press, seen } = outOfStockPage({ ...productApi, clearStock: async () => { throw Object.assign(new Error('x'), { status: 409, code: 'stock_conflict', params: { name: 'Lip balm' } }) } })
    await press()
    assert.deepEqual(seen.notices, ['Stock of Lip balm went up. Nothing was changed. Check it and press again.'])
    assert.equal(seen.pinned.size, 0)
    assert.deepEqual(seen.selections, [])
  })

  await runTest('Change branch: three products are one request, and the page records no Undo of its own', async () => {
    const { move, sentBodies } = changeBranchPage()
    const result = await move([1, 2, 3], 2)
    assert.equal(sentBodies.length, 1)
    assert.deepEqual(sentBodies[0].items, [1, 2, 3].map((productId) => ({ productId, quantity: 10 })))
    assert.deepEqual([sentBodies[0].fromBranchId, sentBodies[0].toBranchId, result.done, result.failedIds], [1, 2, 3, []])
    assert.doesNotMatch(handlerSource('handleBulkChangeBranch'), /pushAction/)
  })

  await runTest('Change branch: the same id after a lost answer; two sources are two requests; no stock is skipped', async () => {
    const { move, sentBodies, failNext } = changeBranchPage()
    failNext(Object.assign(new Error('lost'), { status: 503 }))
    const first = await move([1, 2, 3], 2)
    assert.deepEqual([first.done, first.failedIds, first.groups[0].error], [0, [1, 2, 3], 'lost'])
    await move([1, 2, 3], 2)
    assert.equal(sentBodies[1].client_request_id, sentBodies[0].client_request_id)
    const mixed = await move([1, 4, 5], 2)
    assert.deepEqual(sentBodies.slice(2).map((body) => body.fromBranchId), [1, 3])
    assert.deepEqual([mixed.done, mixed.skippedIds], [2, [5]])
  })
  await runTest('a page over 100 rows goes in parts; a refused part keeps the rest selected, and a repeat keeps its id', async () => {
    const ids = Array.from({ length: 150 }, (_, i) => i + 1)
    const bodies: Array<Record<string, any>> = []
    let failAt = 2
    const api = { ...productApi, clearStock: async (body: any) => {
      bodies.push(body)
      if (bodies.length === failAt) throw Object.assign(new Error('lost'), { status: 503 })
      return { success: true, changed: body.products.length }
    } } as typeof productApi
    const kept = { current: new Map<string, unknown>() }
    const first = outOfStockPage(api, ids, kept)
    await first.press()
    assert.deepEqual(bodies.map((body) => body.products.length), [100, 50])
    assert.deepEqual(first.seen.selections, [ids.slice(100)])
    assert.equal(first.seen.pinned.size, 100)
    assert.deepEqual(first.seen.notices, ['100 product(s) done. 50 not done and still selected: lost'])
    failAt = 0
    await outOfStockPage(api, ids.slice(100), kept).press()
    assert.equal(bodies[2].client_request_id, bodies[1].client_request_id)
  })

  await runTest('after a clear or a move the page forgets its own earlier Undo entries', async () => {
    const { press, seen } = outOfStockPage()
    await press()
    assert.equal(seen.forgotten, 1)
    assert.match(handlerSource('handleBulkChangeBranch'), /forgetPageActions\(\)/)
    assert.match(products, /const load = useCallback\(async [^\n]*\{\n\s*pendingClearRef\.current\.clear\(\)\n\s*pendingMovesRef\.current\.clear\(\)/, 'a reload drops the kept ids')
  })

  await runTest('Change branch: 250 products go as parts of 200; a refused later part says what moved', async () => {
    const { move, sentBodies, failNext } = changeBranchPage(2)
    failNext(Object.assign(new Error('no'), { status: 409 }))
    const result = await move(Array.from({ length: 250 }, (_, i) => 1000 + i), 2)
    assert.deepEqual(sentBodies.map((body) => body.items.length), [200, 50])
    assert.deepEqual([result.done, result.failedIds.length, result.groups], [200, 50, [{ fromBranchId: 1, moved: 200, left: 50, error: 'no' }]])
  })
} finally {
  globalThis.fetch = originalFetch
  setSyncServerUrl('')
  __resetApiWriteDedupeForTests()
}

if (failed) process.exit(1)
