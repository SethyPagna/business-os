// Job 5 (owner, 26 Dec 2026): column widths are dragged at the edge between two headings with a mouse from 1024px, double-click resets, arrow
// keys work on the handle, each person keeps their own per table on the device, and nothing changes before the first drag.
//
// Run: node tests/columnWidths.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import {
  clampWidth, MAX_WIDTH_REM, MIN_WIDTH_REM, parseStoredWidths, widthAfterMove, widthsStorageKey,
} from '../src/components/shared/columnWidths.ts'

const read = (file: string) => fs.readFileSync(new URL(`../src/components/${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

test('a width is saved under its own name, per table and person', () => {
  assert.equal(widthsStorageKey('products', 7), 'bos_table_widths_products.v1.u7')
  assert.equal(widthsStorageKey('expenses', undefined), 'bos_table_widths_expenses.v1.uanon')
  assert.ok(!widthsStorageKey('products', 7).startsWith('bos_table_columns_'), 'never over the column choice')
})

test('a stored value that is wrong is ignored, so the table keeps its own widths', () => {
  for (const raw of [null, '', 'x', '[]', '5', 'null']) assert.deepEqual(parseStoredWidths(raw), {})
  assert.deepEqual(parseStoredWidths('{"price":9.5,"stock":"a","cost":-1,"sku":900}'), { price: 9.5, cost: MIN_WIDTH_REM, sku: MAX_WIDTH_REM })
  assert.equal(clampWidth(1), MIN_WIDTH_REM)
})

test('the edge follows the mouse and the arrow keys, on either side of a column', () => {
  assert.equal(widthAfterMove(8, 32, 'right'), 10, 'right edge dragged right widens (16px = 1rem)')
  assert.equal(widthAfterMove(8, 32, 'left'), 6, 'left edge dragged right narrows')
  assert.equal(widthAfterMove(8, -32, 'left'), 10)
  assert.equal(widthAfterMove(5, -160, 'right'), MIN_WIDTH_REM)
})

test('the handle is mouse only from 1024px, keyboard reachable, and double-click resets', () => {
  const handle = read('shared/ColumnResizeHandle.tsx')
  assert.match(handle, /pointerType !== 'mouse'/, 'never on touch')
  assert.match(handle, /role="separator"/)
  assert.match(handle, /tabIndex=\{0\}/)
  assert.match(handle, /onDoubleClick=\{onReset\}/)
  assert.match(handle, /ArrowLeft/)
  assert.match(handle, /ArrowRight/)
  assert.match(handle, /hidden [^`'"]*lg:block/)
  assert.match(handle, /pointer:coarse/)
})

test('Products and Expenses use the one piece; before a drag Expenses keeps the decided widths', () => {
  for (const file of ['products/surfaces/ProductsListSurface.tsx', 'fees/FeesPage.tsx']) {
    const source = read(file)
    assert.match(source, /ColumnResizeHandle/, file)
    assert.match(source, /useColumnWidths\(/, file)
  }
  const fees = read('fees/FeesPage.tsx')
  for (const width of ["time: 'w-[4.5rem] lg:w-[5.5rem]'", "type: 'w-[8rem]'", "category: 'w-[9rem] lg:w-[11rem] xl:w-[12rem]'", "amount: 'w-[9rem]'"]) assert.ok(fees.includes(width), width)
  // At 768 px the menu leaves the frame 498 px: every column up to the amount fits in it.
  const small = /FEE_COLUMN_CLASS = \{([^}]*)\}/.exec(fees)?.[1].match(/'w-\[([\d.]+)rem\]/g)?.map((width) => Number(/[\d.]+/.exec(width)?.[0])) ?? []
  assert.equal(small.length, 4)
  assert.ok(small.reduce((sum, width) => sum + width, 0) * 16 <= 498, `${small}`)
  assert.match(fees, /<th[^>]*className="relative !text-right[^"]*"[^>]*>\{tr\('amount', 'Amount'\)\}/, 'Amount heading stands over its right-aligned figures')
  assert.match(fees, /dense-data-table[^"]*\btable-fixed\b|\btable-fixed\b[^"]*dense-data-table/, 'declared widths hold')
})
