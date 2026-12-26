// The Inventory list folds its optional sales columns under the product name when fixed columns would squeeze the name
// (owner, 4 Dec 2026: the name always keeps about 12rem). Run: node tests/inventoryCheckSalesFold.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { FIELD_WIDTH_REM, NAME_MIN_REM, SALES_WIDTH_REM, fixedColumnsNeedRem, salesFolds } from '../src/components/inventory/config/inventoryCheckSalesFold.ts'

const base = { fields: ['before', 'now', 'counted', 'count', 'last'], sales: ['netSold', 'revenue', 'cogs', 'profit'], picks: false, lastShown: true }
const need = fixedColumnsNeedRem(base)
// 0.875 edge + 2.5 image + 12 name + (4+6+4+6.5+10) + (5+6+6+6) + 10 gaps of 0.5
assert.equal(need, 0.875 + 2.5 + 12 + 30.5 + 23 + 5, 'all columns need 73.875rem')
assert.equal(fixedColumnsNeedRem({ ...base, lastShown: false }), 0.875 + 2.5 + 12 + 20.5 + 23 + 4.5,'Last checked is not a column below 1280px')
assert.equal(fixedColumnsNeedRem({ ...base, picks: true }), need + 3, 'the issue tick adds its box and a gap')
assert.ok(fixedColumnsNeedRem({ ...base, sales: ['netSold'] }) < need, 'fewer sales columns need less')

const at = (rem: number, extra: object = {}) => salesFolds({ ...base, ...extra, widthPx: rem * 16, remPx: 16, sheetWidth: true })
assert.equal(at(need - 0.01), true, 'one hair too narrow folds')
assert.equal(at(need), false, 'exactly enough stays fixed')
assert.equal(at(64.7), true, 'the 1280px page (about 1035px of list) folds with four columns')
assert.equal(at(81), false, 'the 1536px page stays fixed')
assert.equal(salesFolds({ ...base, widthPx: 500, remPx: 16, sheetWidth: false }), false, 'under 1024px the row already folds its facts: nothing changes')
assert.equal(salesFolds({ ...base, sales: [], widthPx: 100, remPx: 16, sheetWidth: true }), false, 'no sales column: nothing to fold')
assert.equal(salesFolds({ ...base, widthPx: 0, remPx: 16, sheetWidth: true }), false, 'an unmeasured list does not fold')
assert.equal(at(70, { sales: ['netSold', 'revenue'] }), false, 'two columns fit where four do not')

const rows = fs.readFileSync(new URL('../src/components/inventory/InventoryCheckListRows.tsx', import.meta.url), 'utf8')
const box = rows.match(/const CELL_BOX[^{]*\{([\s\S]*?)\n\}/)?.[1] ?? ''
for (const [key, rem] of [...Object.entries(FIELD_WIDTH_REM), ...Object.entries(SALES_WIDTH_REM)]) {
  const width = Number.isInteger(rem) ? `lg:w-${rem * 4}` : `lg:w-\\[${rem}rem\\]`
  assert.match(box, new RegExp(`${key}: '[^']*${width}[ ']`), `${key} is ${rem}rem wide in CELL_BOX, as the fold arithmetic assumes`)
}
assert.equal(NAME_MIN_REM, 12)
assert.match(rows, /sales\?\.folded|sales\.folded/, 'the row reads the fold')
assert.match(rows, /folded \? null : sales\?\.columns/, 'the header draws no sales headings while folded')

console.log('PASS inventory check sales fold: arithmetic, boundaries, widths pinned to the row classes')
