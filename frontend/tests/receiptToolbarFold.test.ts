// The receipt window's row folds by the room it has (receiptToolbarFold.ts): everything while it fits, then
// PDF and Return into More, then icons, and on a phone the language too.
//
// Run: node tests/receiptToolbarFold.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RECEIPT_TOOLBAR_PHONE_BELOW, pickReceiptToolbarLevel } from '../src/components/receipt/receiptToolbarFold.ts'

const needed = [720, 560, 430]

test('a wide row folds nothing, and each narrower row folds only what does not fit', () => {
  assert.equal(pickReceiptToolbarLevel(1040, needed), 0)
  assert.equal(pickReceiptToolbarLevel(720, needed), 0, 'an exact fit does not fold')
  assert.equal(pickReceiptToolbarLevel(719, needed), 1)
  assert.equal(pickReceiptToolbarLevel(559, needed), 2)
  assert.equal(pickReceiptToolbarLevel(429, needed), 3)
})

test('phone widths always take the phone row, whatever would fit', () => {
  for (const width of [288, 320, 360, 390, 414, RECEIPT_TOOLBAR_PHONE_BELOW - 1]) {
    assert.equal(pickReceiptToolbarLevel(width, [200, 200, 200]), 3, `${width}`)
  }
  assert.equal(pickReceiptToolbarLevel(RECEIPT_TOOLBAR_PHONE_BELOW, needed), 3)
  assert.equal(pickReceiptToolbarLevel(448, needed), 2, 'the till window keeps the language')
})

test('a level not yet measured is tried, so it can be measured', () => {
  assert.equal(pickReceiptToolbarLevel(600, []), 0)
  assert.equal(pickReceiptToolbarLevel(600, [720]), 1)
  assert.equal(pickReceiptToolbarLevel(500, [720, 560]), 2)
})
