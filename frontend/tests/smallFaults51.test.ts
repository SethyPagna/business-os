// Small faults met while trying the owner's wishes (1 Jan 2027).
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { returnReasonWords } from '../src/components/returns/helpers/returnReasonPresets.ts'
import { reviewStockLine,stockSessionDoneText, type StockSessionLine } from '../src/utils/stockSessionDraft.ts'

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
  assert.equal(stockSessionDoneText([line({ mode: 'remove' })], tr), 'Removed · Lines: 1')
  assert.equal(stockSessionDoneText([line({ mode: 'set' }), line({ mode: 'remove', key: 'k2' })], tr), 'Removed · Lines: 1 | Set · Lines: 1')
  assert.equal(stockSessionDoneText([line({})], tr), en.stock_session_completed.replace('{count}', '1'))
})

runTest('2: a tagged Add leaves the sellable stock where it is', () => {
  const tagged = reviewStockLine(line({ conditionTag: 'opened', quantity: 1, freeQuantity: 1 }), '1')
  assert.deepEqual([tagged.stockBefore, tagged.stockAfter, tagged.heldAdded], [67, 67, 2])
  const plain = reviewStockLine(line({}), '1')
  assert.deepEqual([plain.stockBefore, plain.stockAfter, plain.heldAdded], [67, 68, 0])
})

const km = pack('km')
const trKm = (key: string, fallback: string): string => km[key] || fallback

runTest('4: the app\'s own return reasons read in Khmer, a typed one stays as typed', () => {
  assert.equal(returnReasonWords('Defective / Damaged', trKm), km.reason_defective)
  assert.equal(returnReasonWords('Replacement items cancelled with the return', trKm), km.return_cancel_replacement_reason)
  assert.equal(returnReasonWords('Box was wet', trKm), 'Box was wet')
  for (const key of Object.keys(en).filter((name) => /^reason_(defective|wrong|changed|not_described|duplicate|expired|quality|excess)/.test(name))) {
    assert.equal(returnReasonWords(en[key], trKm), km[key], key)
  }
})

runTest('5: a return message does not read "Success: Success"', () => {
  for (const name of ['NewReturnModal', 'EditReturnModal']) {
    assert.doesNotMatch(readFileSync(new URL(`../src/components/returns/${name}.tsx`, import.meta.url), 'utf8'), /T\('success',/, name)
  }
})

runTest('8: no screen puts "@" in front of a name', () => {
  const root = new URL('../src/components/', import.meta.url)
  const screens = readdirSync(new URL('inventory/', root)).filter((name) => /^(InventoryCheck|inventoryCheck)/.test(name)).map((name) => `inventory/${name}`)
    .concat('users/Users.tsx', 'users/UserDetailSheet.tsx', 'users/UserProfileModal.tsx')
  assert.deepEqual(screens.filter((name) => /`@\$\{|>\s*@\{/.test(readFileSync(new URL(name, root), 'utf8'))), [])
})

runTest('9: Edit Product names "Adjust stock" only to a person who has it', () => {
  const form = readFileSync(new URL('../src/components/products/forms/ProductForm.tsx', import.meta.url), 'utf8')
  assert.match(form, /\{isEditMode && canSetOpeningStock\(user\) \? \(\s*<p[^>]*>\s*<Sentences text=\{tr\(\s*'product_stock_quantity_locked_hint'/)
  assert.match(form, /\{canSetOpeningStock\(user\) \? \(\s*<p[^>]*>\s*\{tr\('adjust_stock_separate_hint'/)
})

runTest('7: the Losses card face says how many pieces have no cost', () => {
  for (const name of ['dashboard/Dashboard.tsx', 'sales/Sales.tsx']) {
    const source = readFileSync(new URL(`../src/components/${name}`, import.meta.url), 'utf8')
    assert.match(source, /sub: [^\n]*withoutCostText\((aRemovalUnvalued|losses\.unvalued), translateOr\)/, name)
  }
})

if (failed) process.exit(1)
