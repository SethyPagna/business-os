// Small faults met while trying the owner's wishes (1 Jan 2027).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { reviewStockLine, stockSessionDoneText, type StockSessionLine } from '../src/utils/stockSessionDraft.ts'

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

const pack = (language: string): Record<string, string> => JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8'))
const en = pack('en')
const tr = (key: string, fallback: string): string => en[key] || fallback

const line = (over: Partial<StockSessionLine>): StockSessionLine => ({
  key: 'k1', requestId: 'stockline_1', product: { id: 1, name: 'Fixture', stock_quantity: 67, branch_stock: [{ branch_id: 1, quantity: 67 }] },
  productName: 'Fixture', mode: 'add', quantity: 1, freeQuantity: 0, unitCost: '4', sellingPrice: '', freeGoods: false, expiryDate: '', batchChoice: 'new', batchLabel: '', savedReason: '', reason: '', conditionTag: '', createdProduct: false, status: 'queued', detail: '', ...over,
})

runTest('1: Remove and Set do not answer "Received"', () => {
  assert.equal(stockSessionDoneText([line({ mode: 'remove' })], tr), 'Removed: 1')
  assert.equal(stockSessionDoneText([line({ mode: 'set' }), line({ mode: 'set', key: 'k2' })], tr), 'Set: 2')
  assert.equal(stockSessionDoneText([line({})], tr), en.stock_session_completed.replace('{count}', '1'))
})

runTest('2: a tagged Add leaves the sellable stock where it is', () => {
  const tagged = reviewStockLine(line({ conditionTag: 'opened', quantity: 1, freeQuantity: 1 }), '1')
  assert.deepEqual([tagged.stockBefore, tagged.stockAfter, tagged.heldAdded], [67, 67, 2])
  const plain = reviewStockLine(line({}), '1')
  assert.deepEqual([plain.stockBefore, plain.stockAfter, plain.heldAdded], [67, 68, 0])
})

if (failed) process.exit(1)
