// Which received dates are in view (owner, 27 Dec 2026).
//
// Run: node tests/receivedDatesView.test.ts
import assert from 'node:assert/strict'
import { splitReceivedDates } from '../src/utils/receivedDatesView.ts'

const lots = (...quantities: number[]) => quantities.map((quantity, index) => ({ id: index + 1, quantity }))
const view = (list: ReturnType<typeof lots>, options: { showMore?: boolean; showEmpty?: boolean; editing?: number } = {}) => {
  const result = splitReceivedDates(list, {
    quantityOf: (lot) => lot.quantity,
    isEditing: (lot) => lot.id === options.editing,
    showMore: !!options.showMore,
    showEmpty: !!options.showEmpty,
  })
  return { stock: result.stock.map((lot) => lot.id), more: result.moreCount, less: result.canShowLess, empty: result.empty.map((lot) => lot.id), emptyCount: result.emptyCount }
}

const mixed = lots(5, 0, 4, 3, 2, 0, 1)
assert.deepEqual(view(mixed), { stock: [1, 3, 4], more: 2, less: false, empty: [], emptyCount: 2 })
assert.deepEqual(view(mixed, { showMore: true }), { stock: [1, 3, 4, 5, 7], more: 0, less: true, empty: [], emptyCount: 2 })
assert.deepEqual(view(mixed, { showEmpty: true }), { stock: [1, 3, 4], more: 2, less: false, empty: [2, 6], emptyCount: 2 })
console.log('PASS the latest three with stock, then "Show N more", and the dates with no stock behind their row')

assert.deepEqual(view(lots(0, 0, 0, 0, 0)), { stock: [], more: 0, less: false, empty: [1, 2, 3], emptyCount: 2 })
assert.deepEqual(view(lots(0, 0, 0, 0, 0), { showEmpty: true }).empty, [1, 2, 3, 4, 5])
assert.deepEqual(view(lots(0, 0)), { stock: [], more: 0, less: false, empty: [1, 2], emptyCount: 0 })
console.log('PASS with no stock anywhere the latest three are in view')

assert.deepEqual(view(mixed, { editing: 7 }), { stock: [1, 3, 4, 7], more: 1, less: false, empty: [], emptyCount: 2 })
assert.deepEqual(view(mixed, { editing: 6 }), { stock: [1, 3, 4], more: 2, less: false, empty: [6], emptyCount: 1 })
console.log('PASS a date being edited stays in view and the numbers still say what is not')
