import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { __resetApiWriteDedupeForTests, setSyncServerUrl } from '../src/api/http.ts'
import { adjustStock } from '../src/api/inventoryWriteTransport.ts'
import { transferStock } from '../src/api/branchTransport.ts'
import * as helpers from '../src/components/products/helpers/productWriteHelpers.ts'
import { runConcurrentTasks } from '../src/utils/bulkOps.ts'

// Undo / Redo of Set out of stock and of a branch move must change stock once per line and direction, also when one line
// failed and staff tap again. The callbacks below are Products.tsx's own source, run against the real helpers and the
// real transports; only fetch is replaced, by a Worker that keeps receipts by client_request_id as the real one does.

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
let refused = new Set<number>()
let lostAnswers = new Set<number>()

const originalFetch = globalThis.fetch
globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const body = JSON.parse(String(init?.body || '{}')) as Record<string, any>
  const productId = Number(body.productId)
  const id = String(body.client_request_id)
  assert.match(id, /^[A-Za-z0-9_-]{8,120}$/)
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

const replayRemovals = build(callbackSource('replayRecordedRemovals'), page)
const replayTransfers = build(callbackSource('replayRecordedTransfers'), page)

const reset = () => { stock.clear(); receipts.clear(); refused = new Set(); lostAnswers = new Set() }
const removedThree = () => [1, 2, 3].map((productId) => ({ productId, branchId: 1, quantity: 10 }))
const levels = (branchId = 1) => [1, 2, 3].map((productId) => onHand(productId, branchId))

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
  await runTest('Undo of Set out of stock, one line refused, tapped twice: no line is added twice', async () => {
    const removed = removedThree()
    refused = new Set([3])
    await assert.rejects(replayRemovals(removed, 'undo', 'Undo'))
    await assert.rejects(replayRemovals(removed, 'undo', 'Undo'))
    assert.deepEqual(levels(), [10, 10, 0])
    refused = new Set()
    await replayRemovals(removed, 'undo', 'Undo')
    assert.deepEqual(levels(), [10, 10, 10])
  })

  await runTest('a line whose answer was lost is not applied again', async () => {
    const removed = removedThree()
    lostAnswers = new Set([2])
    await assert.rejects(replayRemovals(removed, 'undo', 'Undo'))
    await replayRemovals(removed, 'undo', 'Undo')
    assert.deepEqual(levels(), [10, 10, 10])
  })

  await runTest('Undo, Redo, Undo: each direction applies once, also when a Redo half fails', async () => {
    const removed = removedThree()
    await replayRemovals(removed, 'undo', 'Undo')
    refused = new Set([2])
    await assert.rejects(replayRemovals(removed, 'redo', 'Redo'))
    assert.deepEqual(levels(), [0, 10, 0])
    refused = new Set()
    await replayRemovals(removed, 'redo', 'Redo')
    assert.deepEqual(levels(), [0, 0, 0])
    await replayRemovals(removed, 'undo', 'Undo')
    assert.deepEqual(levels(), [10, 10, 10])
    await replayRemovals(removed, 'redo', 'Redo')
    assert.deepEqual(levels(), [0, 0, 0])
  })

  await runTest('two actions that removed the same figures are two actions', async () => {
    await replayRemovals(removedThree(), 'undo', 'Undo')
    await replayRemovals(removedThree(), 'undo', 'Undo')
    assert.deepEqual(levels(), [20, 20, 20])
  })

  await runTest('Undo of a branch move, one line refused, tapped twice: no line moves twice', async () => {
    const moved = [1, 2, 3].map((productId) => ({ productId, fromBranchId: 1, toBranchId: 2, quantity: 10 }))
    for (const productId of [1, 2, 3]) stock.set(key(productId, 2), 10 + (productId === 1 ? 4 : 0))
    refused = new Set([3])
    await assert.rejects(replayTransfers(moved, 'undo', 'Undo'))
    await assert.rejects(replayTransfers(moved, 'undo', 'Undo'))
    assert.deepEqual(levels(1), [10, 10, 0])
    assert.deepEqual(levels(2), [4, 0, 10])
    refused = new Set()
    await replayTransfers(moved, 'undo', 'Undo')
    await replayTransfers(moved, 'redo', 'Redo')
    await replayTransfers(moved, 'undo', 'Undo')
    assert.deepEqual(levels(1), [10, 10, 10])
    assert.deepEqual(levels(2), [4, 0, 0])
  })

  await runTest('Set out of stock with one refused line still offers Undo for the lines that were done', async () => {
    for (const productId of [1, 2, 3]) stock.set(key(productId, 1), 10)
    refused = new Set([2])
    const rows = [1, 2, 3].map((id) => ({ id, stock_quantity: 10, branch_stock: [{ branch_id: 1, quantity: 10 }] }))
    const pinnedEditedProductsRef = { current: new Map<number, unknown>() }
    const history: Array<{ label: string; undo: () => Promise<void> }> = []
    const notices: string[] = []
    let selected: number[] = []
    const clearProductStockByIds = build(callbackSource('clearProductStockByIds'), {
      ...page,
      pinnedEditedProductsRef,
      fetchProductsByIds: async () => rows,
    })
    const handleBulkOutOfStock = build(handlerSource('handleBulkOutOfStock'), {
      selectedVisibleIds: [1, 2, 3],
      selectedVisibleCount: 3,
      bulkActionBusy: false,
      productsById: new Map(rows.map((row) => [row.id, row])),
      tr: (_key: string, fallback: string) => fallback,
      askToConfirm: async () => true,
      snapshotProductsByIds: () => JSON.parse(JSON.stringify(rows)),
      setBulkActionBusy: () => {},
      pinnedEditedProductsRef,
      clearProductStockByIds,
      setSelectedIds: (next: Set<number>) => { selected = [...next] },
      actionHistory: { pushAction: (entry: { label: string; undo: () => Promise<void> }) => history.push(entry) },
      replayRecordedRemovals: replayRemovals,
      notify: (message: string) => notices.push(message),
    })

    await handleBulkOutOfStock()

    assert.deepEqual(levels(), [0, 10, 0])
    assert.deepEqual(selected, [2], 'the failed product stays selected')
    assert.equal(pinnedEditedProductsRef.current.has(2), false, 'the failed product is not shown as emptied')
    assert.deepEqual(notices, ['2 product(s) set to out-of-stock, 1 failed'])
    assert.equal(history.length, 1)
    assert.equal(history[0].label, 'Set 2 products out of stock')
    await history[0].undo()
    assert.deepEqual(levels(), [10, 10, 10])
  })
} finally {
  globalThis.fetch = originalFetch
  setSyncServerUrl('')
  __resetApiWriteDedupeForTests()
}

if (failed) process.exit(1)
