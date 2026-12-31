// UI-STOCK S12 + S14: Free is a per-item QUANTITY on Add (stock in = qty + free,
// the supplier is paid for qty). Owner answer 30 Sep 06:40: it is not an entry
// column -- each Add item gets a free row under it, added from the item with
// only a quantity and shown as a discounted line. An Add line may also carry a
// new selling price for the same product row (latest wins, rounded up).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stockReceiptGateCode } from '../src/utils/stockReceiptFields.ts'
import {
  buildStockLineRequest,
  catalogCostOf,
  freeRowText,
  lineDeclaresFree,
  lineEntryRefusal,
  lineNeedsCreate,
  linePaidTotal,
  lineSellingPriceChange,
  lineWireUnitCost,
  reviewStockLine,
  sessionItemsTotal,
  sessionLinesRefusal,
  setLineFreeQuantity,
  type LineRequestContext,
  type StockSessionLine,
} from '../src/utils/stockSessionDraft.ts'
import { receiveBatchWireBody } from '../src/api/batchesTransport.ts'

let failed = 0
function runTest(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

const src = (relative: string): string => readFileSync(new URL(`../src/${relative}`, import.meta.url), 'utf8')

function line(overrides: Partial<StockSessionLine> = {}): StockSessionLine {
  return {
    key: 'k1',
    requestId: 'stockline_1',
    product: { id: 7, name: 'SK-II Cleanser', selling_price_usd: 5, cost_price_usd: 3.2, stock_quantity: 0, branch_stock: [{ branch_id: 1, quantity: 0 }] },
    productName: 'SK-II Cleanser',
    mode: 'add',
    quantity: 10,
    freeQuantity: 0,
    unitCost: '3.5',
    sellingPrice: '5',
    freeGoods: false,
    expiryDate: '',
    batchChoice: 'new',
    batchLabel: 'New',
    savedReason: '',
    reason: '',
    conditionTag: '',
    createdProduct: false,
    status: 'queued',
    detail: '',
    ...overrides,
  }
}

const ctx: LineRequestContext = {
  branchId: '1',
  receivedDate: '2026-09-30',
  supplier: { supplierId: 4, supplierName: 'Bong Long' },
  paymentStatus: 'paid',
  creditDueDate: '',
  sessionId: 1700000000000,
  canEditPrice: true,
  reasonFor: (entry) => entry.reason || 'Stock-in session',
}

runTest('receipt review preserves canonical unknown and recorded zero over a stale mirror', () => {
  const product = { ...line().product, stock_quantity: 3, cost_price_usd: null, purchase_price_usd: 19.1234 }
  assert.equal(catalogCostOf(product), null)
  assert.equal(catalogCostOf({ ...product, cost_price_usd: 0 }), 0)
  assert.equal(catalogCostOf({ ...product, cost_price_usd: undefined }), 19.1234)
  const review = reviewStockLine(line({ product, quantity: 0, freeQuantity: 2, unitCost: '', freeGoods: true }), '1', { status: 'ready', beforeUsd: null, afterUsd: null })
  assert.equal(review.costBefore, null)
  assert.equal(review.costAfter, null, 'free incoming units are excluded from the mean and cannot invent a catalog zero')
  const knownZero = reviewStockLine(line({ product: { ...product, cost_price_usd: 0 }, quantity: 0, freeQuantity: 2, unitCost: '', freeGoods: true }), '1', { status: 'ready', beforeUsd: 0, afterUsd: 0 })
  assert.equal(knownZero.costBefore, 0)
  assert.equal(knownZero.costAfter, 0)
})

runTest('gate mirror: qty 0 + free n is the declared-free receipt; a $0 cost with paid units still needs the declaration', () => {
  assert.equal(stockReceiptGateCode({ isStockIn: true, supplierName: 'Bong Long', unitCostUsd: 0, quantity: 0, freeQuantity: 2 }), '')
  assert.equal(stockReceiptGateCode({ isStockIn: true, supplierName: 'Bong Long', unitCostUsd: 0, quantity: 3, freeQuantity: 2 }), 'free_goods_required')
  assert.equal(stockReceiptGateCode({ isStockIn: true, supplierName: 'Bong Long', unitCostUsd: 0, quantity: 0, freeQuantity: 0 }), 'free_goods_required')
  // Free units never waive the supplier.
  assert.equal(stockReceiptGateCode({ isStockIn: true, supplierName: '', unitCostUsd: 0, quantity: 0, freeQuantity: 2 }), 'supplier_required')
  assert.equal(lineDeclaresFree(line({ quantity: 0, freeQuantity: 2 })), true)
  assert.equal(lineDeclaresFree(line({ quantity: 3, freeQuantity: 2 })), false)
})

runTest('the supplier is paid for qty only; free units dilute the lot cost (10 at $3.50 + 2 free = 12 at $2.9167)', () => {
  const buyTenGetTwo = line({ quantity: 10, freeQuantity: 2, unitCost: '3.5' })
  assert.equal(linePaidTotal(buyTenGetTwo), 35)
  assert.equal(sessionItemsTotal([buyTenGetTwo, line({ key: 'k2', quantity: 6, unitCost: '12.09' })]), 107.54)
  const review = reviewStockLine(buyTenGetTwo, '1', { status: 'ready', beforeUsd: 3.2, afterUsd: 2.9167 })
  assert.equal(review.stockBefore, 0)
  assert.equal(review.stockAfter, 12, 'stock in = qty + free')
  assert.equal(review.costAfter, 2.9167, 'the authoritative result includes the free-unit dilution')
  assert.equal(lineWireUnitCost(line({ quantity: 0, freeQuantity: 5, unitCost: '3.5' })), 0, 'a fully free line carries cost 0')
  assert.equal(lineWireUnitCost(line({ unitCost: '' })), null, 'a blank cost is never zero')
})

runTest('receive wire: free units and the new price ride the line only when they apply', () => {
  const request = buildStockLineRequest(line({ quantity: 10, freeQuantity: 2, sellingPrice: '5.501' }), ctx)
  assert.equal(request.wire, 'receive')
  const body = request.body as Record<string, unknown>
  assert.equal(body.quantity, 10)
  assert.equal(body.freeQuantity, 2)
  assert.equal(body.unitCostUsd, 3.5, 'the PAID unit cost goes on the wire; the Worker divides')
  assert.equal(body.sellingPriceUsd, 5.51, 'selling prices round UP to the cent')
  assert.equal(body.clientRequestId, 'stockline_1')
  const wire = receiveBatchWireBody(body as never)
  assert.equal(wire.free_quantity, 2)
  assert.equal(wire.selling_price_usd, 5.51)
  // Absent, not 0/null, so an older line's retry keeps its 0192 fingerprint.
  const plain = receiveBatchWireBody(buildStockLineRequest(line(), ctx).body as never)
  assert.equal('free_quantity' in plain, false)
  assert.equal('selling_price_usd' in plain, false)
  assert.equal('freeQuantity' in buildStockLineRequest(line(), ctx).body, false)
})

runTest('selling price: unchanged sends nothing, lower is allowed (latest wins), no price-edit permission sends nothing', () => {
  assert.equal(lineSellingPriceChange(line({ sellingPrice: '5' })), null)
  assert.equal(lineSellingPriceChange(line({ sellingPrice: '5.00' })), null)
  assert.equal(lineSellingPriceChange(line({ sellingPrice: '4.5' })), 4.5)
  assert.equal(lineSellingPriceChange(line({ sellingPrice: '' })), null)
  assert.equal(lineSellingPriceChange(line({ mode: 'remove', sellingPrice: '9' })), null)
  const denied = buildStockLineRequest(line({ sellingPrice: '9' }), { ...ctx, canEditPrice: false }).body as Record<string, unknown>
  assert.equal('sellingPriceUsd' in denied, false)
  const review = reviewStockLine(line({ sellingPrice: '5.5' }), '1')
  assert.equal(review.priceBefore, 5)
  assert.equal(review.priceAfter, 5.5)
  assert.equal(reviewStockLine(line(), '1').priceAfter, null, 'an unchanged price is not shown as a change')
})

runTest('a tagged Add goes through /adjust with the same free and price fields', () => {
  const request = buildStockLineRequest(line({ conditionTag: 'damaged', freeQuantity: 1, sellingPrice: '6' }), ctx)
  assert.equal(request.wire, 'adjust')
  const body = request.body as Record<string, unknown>
  assert.equal(body.type, 'add')
  assert.equal(body.conditionTag, 'damaged')
  assert.equal(body.freeQuantity, 1)
  assert.equal(body.sellingPriceUsd, 6)
  assert.equal(body.client_request_id, 'stockline_1')
})

runTest('Free and price are Add-only: Remove and Set bodies never carry them', () => {
  for (const mode of ['remove', 'set'] as const) {
    const body = buildStockLineRequest(line({ mode, freeQuantity: 3, sellingPrice: '9', batchChoice: 12, expectedLotQuantity: 30 }), ctx).body as Record<string, unknown>
    assert.equal('freeQuantity' in body, false, `${mode} must not carry free units`)
    assert.equal('sellingPriceUsd' in body, false, `${mode} must not carry a price`)
    assert.equal('unitCostUsd' in body, false, `${mode} is not a receipt`)
  }
})

runTest('a free row is added from its item with only a quantity; Remove/Set and saved items take none', () => {
  const lines = [line(), line({ key: 'rm', mode: 'remove', batchChoice: 3 }), line({ key: 'done', status: 'saved' })]
  const withFree = setLineFreeQuantity(lines, 'k1', '2')
  assert.equal(withFree[0].freeQuantity, 2)
  assert.equal(withFree[0].quantity, 10, 'the paid units are untouched')
  assert.equal(withFree[0].requestId, 'stockline_1', 'the line keeps its 0192 id')
  assert.equal(setLineFreeQuantity(withFree, 'k1', '')[0].freeQuantity, 0, 'clearing the box removes the free row')
  assert.equal(setLineFreeQuantity(lines, 'k1', '-3')[0].freeQuantity, 0)
  assert.equal(setLineFreeQuantity(lines, 'rm', '2')[1].freeQuantity, 0, 'Remove carries no free units')
  assert.equal(setLineFreeQuantity(lines, 'done', '2')[2].freeQuantity, 0, 'a saved item is history')
})

runTest('the free row reads as a discounted line: 2 x $3.50 (-$3.50) = $0.00', () => {
  const usd = '$'
  assert.equal(freeRowText(line({ freeQuantity: 2 }), usd), `2 × ${usd}3.50 (−${usd}3.50) = ${usd}0.00`)
  assert.equal(freeRowText(line({ freeQuantity: 5, unitCost: '' }), usd), `5 × ${usd}0.00 (−${usd}0.00) = ${usd}0.00`)
})

runTest('a fully free product: the item may be added with Qty 0, then Next waits for its free row', () => {
  const base = { mode: 'add' as const, hasProduct: true, branchId: '1', unitCost: '', lotChoice: 'new' as const, lot: null, canReceive: true, canEditCosts: true, branchQuantity: 0 }
  assert.equal(lineEntryRefusal({ ...base, quantity: '0', supplierName: 'Bong Long' }), null, 'no cost is asked for units that cost nothing')
  assert.equal(lineEntryRefusal({ ...base, quantity: '0', supplierName: '' })?.gate, 'supplier_required', 'free goods still name their supplier')
  assert.equal(lineEntryRefusal({ ...base, quantity: '3', supplierName: 'Bong Long', unitCost: '0' })?.gate, 'free_goods_required', 'a typed $0 with paid units is still refused')
  assert.equal(lineEntryRefusal({ ...base, quantity: '', supplierName: 'Bong Long', unitCost: '3' })?.field, 'qty', 'a blank Qty is not 0')
  const empty = line({ quantity: 0, freeQuantity: 0 })
  assert.equal(sessionLinesRefusal([empty], { supplierName: 'Bong Long' })?.key, 'k1', 'an item with no units at all blocks Next')
  assert.equal(sessionLinesRefusal([line({ quantity: 0, freeQuantity: 4 })], { supplierName: 'Bong Long' }), null)
  assert.equal(sessionLinesRefusal([line({ mode: 'set', quantity: 0 })], { supplierName: 'Bong Long' }), null, 'Set to 0 is a count')
})

runTest('spec 4.1: Next re-checks every Add item against the receipt gate with the supplier as it is NOW', () => {
  // Items are gated when added; the shared Supplier can be cleared afterwards.
  const shared = { supplierName: 'Bong Long' }
  assert.equal(sessionLinesRefusal([line()], shared), null)
  const cleared = sessionLinesRefusal([line()], { supplierName: '  ' })
  assert.equal(cleared?.key, 'k1')
  assert.equal(cleared?.field, 'supplier', 'the Supplier box is the control to fix')
  assert.equal(cleared?.messageKey, 'stock_receipt_supplier_required')
  assert.equal(sessionLinesRefusal([line({ quantity: 0, freeQuantity: 3 })], { supplierName: '' })?.field, 'supplier', 'free goods still name their supplier')
  // Topping up a lot that already names its supplier needs none (first attribution sticks).
  assert.equal(sessionLinesRefusal([line({ batchChoice: 12, lotSupplierName: 'Acme' })], { supplierName: '' }), null)
  assert.equal(sessionLinesRefusal([line({ unitCost: '' })], shared)?.field, 'cost', 'a cost blanked on Payment is refused before Review')
  assert.equal(sessionLinesRefusal([line({ mode: 'remove', batchChoice: 3 }), line({ key: 's', mode: 'set', batchChoice: 3 })], { supplierName: '' }), null, 'Remove and Set are not receipts')
  assert.equal(sessionLinesRefusal([line({ status: 'saved' })], { supplierName: '' }), null, 'a saved item is history')
  assert.equal(sessionLinesRefusal([line({ quantity: 0, freeQuantity: 0, createPayload: { name: 'New' } })], { supplierName: '' }), null, 'a create-only item receives nothing')
  const modal = src('components/inventory/FastStockInModal.tsx')
  assert.equal((modal.match(/sessionLinesRefusal\(received, \{ supplierName: supplier\.supplierName, supplierHidden: !canViewSupplier\(user\) \}\)/g) || []).length, 1, 'one check, with the live supplier')
  assert.equal((modal.match(/const linesRefusal = linesGate\(\)/g) || []).length, 3, 'and both Next steps (Items and Payment) and Complete run it')
})

runTest('the window of a line asks Qty, Cost, Price and Wholesale; Free units stand under More and in Items; the prices are disabled without products edit, Cost without cost access', () => {
  const entry = src('components/stock-session/StockSessionLineEntry.tsx')
  const more = entry.indexOf('{more ? (')
  assert.ok(more > 0 && entry.indexOf('onChange={onFreeUnits}') > more && entry.indexOf('onChange={onWholesalePrice}') < more, 'owner, 30 Dec: every price at once, free units under More')
  assert.match(entry, /costShown \? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3'/, 'two in a row on a phone, all four from sm up')
  assert.equal((entry.match(/disabled=\{busy \|\| !canEditPrice\}/g) || []).length, 2, 'both prices are inert without products edit')
  assert.match(entry, /const costShown = canViewCosts \|\| canEditCosts/)
  assert.match(entry, /\{costShown \? \(/, 'the Cost input renders only for users who may see or enter costs')
  assert.doesNotMatch(entry, /<\/span>—/, 'everyone else sees no cost at all, not even an empty cell (owner, A263)')
  const items = src('components/stock-session/StockSessionItems.tsx')
  assert.match(items, /Gift/, 'the Free action on the item is an icon')
  assert.match(items, /aria-label=\{giftName\} title=\{giftName\}/, 'named for screen readers and the tooltip')
  assert.match(items, /onFree\(line\.key\); setNamed\(line\.key\)[\s\S]*named === line\.key \? <span role="status"/, 'owner, 30 Dec: pressed, the gift says its name for a moment')
  assert.match(items, /freeRowText\(/, 'the free row reads as a discounted line')
  const modal = src('components/inventory/FastStockInModal.tsx')
  assert.match(modal, /getPermissionTier\('products'\) === 'full' && [a-zA-Z.]+\.can\('products', 'edit'\)/, 'price edit = full products tier + edit')
  const shared = src('components/stock-session/StockSessionSharedDetails.tsx')
  assert.doesNotMatch(shared, /stock_receipt_free_goods/, 'Free is never a shared detail')
})

runTest('a new product is held, then dispatched from its captured attempt at Complete Session, before it is received', () => {
  const held = line({ product: { id: '', name: 'Glow Toner' }, createPayload: { name: 'Glow Toner' }, createRequestId: 'product_req_1' })
  assert.equal(lineNeedsCreate(held), true, 'a held payload with no id still needs its create')
  assert.equal(lineNeedsCreate({ ...held, product: { ...held.product, id: 501 } }), false, 'once the id is written, a retry only receives')
  assert.equal(lineNeedsCreate(line()), false, 'an existing product is never created')
  const modal = src('components/inventory/FastStockInModal.tsx')
  assert.match(modal, /client_request_id: line\.createRequestId/, 'the create attempt keeps the id minted when the payload was held')
  const create = modal.indexOf('const id = await createHeldProduct(line, lines)')
  const persist = modal.indexOf('persistSessionDraft(lines)', create)
  const receive = modal.indexOf('await commitFastStockIn(')
  assert.ok(create > 0 && persist > create && receive > persist, 'create, then the id is persisted synchronously, then the receipt')
  const assertPendingRefusal = (source: string) => {
    assert.match(source, /if \(result\?\.pending\) \{\s*try \{ await finishReceivingProductAttempt\(attempt, 'pending'\) \} catch \{ throw unknownError\(\) \}\s*submissionsRef\.current\.productOutcomes\[line\.key\] = 'pending'\s*throw Object\.assign\(new Error\([^\n]+\), \{ code: 'product_pending_review' \}\)/, 'a review-pending create is durably retained and refused for this session')
  }
  assertPendingRefusal(modal)
  assert.throws(() => assertPendingRefusal(modal.replace("finishReceivingProductAttempt(attempt, 'pending')", "finishReceivingProductAttempt(attempt, 'not_dispatched')")), assert.AssertionError)
  assert.throws(() => assertPendingRefusal(modal.replace("code: 'product_pending_review'", "code: 'ignored_pending'")), assert.AssertionError)
  assert.match(modal, /reviewPending \? \{ needsRemoval: true \} : \{\}/, 'a pending-review line offers only removal')
  assert.equal((modal.match(/createHeldProduct\(/g) || []).length, 1, 'the held create has one caller, the Complete Session loop')
  assert.equal((modal.match(/createProduct\(/g) || []).length, 1, 'createProduct has one call site')
})

if (failed > 0) {
  process.exitCode = 1
  console.error(`\n${failed} stock session free/price test(s) failed`)
} else {
  console.log('\nAll stock session free/price tests passed')
}
