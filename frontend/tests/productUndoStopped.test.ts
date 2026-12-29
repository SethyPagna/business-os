// An Undo that could not put everything back names what it left: the refused products are counted, the changed and the gone ones are listed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildProductWritePayload, restoreProductSnapshotFields } from '../src/components/products/helpers/productWriteHelpers.ts'
import { undoOutcomeText } from '../src/components/products/helpers/undoOutcome.ts'

const pack = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const tr = (key: string) => pack[key] ?? key
const label = (field: string) => (field === 'category' ? 'Category' : field)

const before = [1, 7, 8, 9].map((id) => ({ id, name: `P${id}`, category: 'Skin' }))
const after = before.map((row) => ({ ...row, category: 'New' }))
const error = await restoreProductSnapshotFields(before, after, {
  fetchProductsByIds: async (ids) => ids.filter((id) => id !== 9).map((id) => ({ id })),
  buildPayload: (snapshot) => buildProductWritePayload(snapshot, { id: 1, name: 'Owner' }) as Record<string, unknown>,
  updateProduct: async (id) => {
    if (id === 7) throw new Error('Barcode is used by another product.')
    return id === 8 ? { success: true, kept: [{ field: 'category', to: 'Hair' }] } : { success: true }
  },
}, () => ['category']).then(() => assert.fail('the refused write must stop the Undo from reading as done'), (thrown) => thrown)

assert.equal(error.notRestored, 1)
assert.equal(error.restored, 2) // 1 and 8: the colleague keeps one field of 8, its other fields go back
assert.deepEqual(error.kept.map((row: { name: string }) => row.name).sort(), ['P8', 'P9'])

const text = (outcome: Parameters<typeof undoOutcomeText>[0]) => undoOutcomeText(outcome, tr, label)
assert.equal(
  text({ restored: error.restored, kept: error.kept, notRestored: 1, total: 250, error: error.message }),
  '1 of 250 products was not changed: Barcode is used by another product. Try again. Restored: 2. Changed by someone else and kept: P9: removed or merged; P8: Category Hair',
)
assert.equal(text({ restored: 59, kept: [], notRestored: 190, total: 249, error: 'not saved' }), '190 of 249 products were not changed: not saved Try again. Restored: 59.')
assert.equal(text({ restored: 3, kept: [] }), '')
const many = Array.from({ length: 7 }, (_, i) => ({ id: i, name: `Q${i}`, changes: [{ field: 'removed' }] }))
assert.match(text({ restored: 0, kept: many }), /Q4: removed or merged \+2$/)

const km = JSON.parse(readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>
for (const key of ['product_undo_part', 'product_undo_part_one', 'product_undo_done', 'product_undo_kept', 'product_undo_gone']) assert.ok(pack[key] && km[key], key)

const products = readFileSync(new URL('../src/components/products/Products.tsx', import.meta.url), 'utf8')
assert.match(products, /undoOutcomeText\(\{ restored, kept, notRestored, total: targets\.length/, 'a stopped Undo shows the list too')
console.log('productUndoStopped ok')
