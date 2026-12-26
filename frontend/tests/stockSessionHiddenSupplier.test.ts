// The Worker leaves the supplier out of a received date for a person without "View supplier". A Remove or Set session that names a
// supplier must still offer those dates: with none offered, the line falls back to the branch total and changes other suppliers' dates.
import assert from 'node:assert/strict'
import fs from 'node:fs'

const { defaultLotChoice, sessionLotChoices } = await import(process.env.STOCK_SESSION_DRAFT || '../src/utils/stockSessionDraft.ts')

const named = [
  { id: 1, quantity: 6, received_at: '2026-12-01', supplier_id: 8, supplier_name: 'Other' },
  { id: 2, quantity: 4, received_at: '2026-12-05', supplier_id: 5, supplier_name: 'ABC' },
  { id: 3, quantity: 2, received_at: '2026-12-07', supplier_id: null, supplier_name: null },
]
const unseen = named.map(({ id, quantity, received_at }) => ({ id, quantity, received_at }))
const abc = { supplierId: 5, supplierName: 'ABC' }
const ids = (lots: Array<{ id: number }>) => lots.map((lot) => lot.id).sort()

for (const mode of ['remove', 'set'] as const) {
  assert.deepEqual(ids(sessionLotChoices(mode, named, abc)), [2], `${mode}: a person who sees suppliers gets that supplier's dates only`)
  const choices = sessionLotChoices(mode, unseen, abc)
  assert.deepEqual(ids(choices), [1, 2, 3], `${mode}: a supplier that was not sent is unknown, not another supplier`)
  assert.equal(typeof defaultLotChoice({ mode, choices }), 'number', `${mode}: the line names a received date, never the branch total`)
}

const modal = fs.readFileSync(new URL('../src/components/inventory/FastStockInModal.tsx', import.meta.url), 'utf8')
assert.match(modal, /showSupplier=\{mode === 'add' \|\| canViewSupplier\(user\)\}/, 'Remove and Set do not ask for a supplier that could narrow nothing')

const read = (file: string) => fs.readFileSync(new URL(`../src/components/${file}`, import.meta.url), 'utf8')
assert.match(read('inventory/ManageBatchesModal.tsx'), /batch\.supplier_name === undefined \? null/, 'a hidden supplier is not shown as "No supplier"')
assert.equal((read('products/SelectedConflictMergeReviewModal.tsx').match(/supplier_name === undefined \? null/g) || []).length, 2, 'the merge review hides it too')
assert.equal((read('products/StockInSessionsSection.tsx').match(/seesSupplier \? <CompactSupplierBox/g) || []).length, 2, 'no empty supplier box invites a guess')
assert.match(read('products/forms/VariantFormModal.tsx'), /seesSupplier \? \{\} : \{ supplier_from_product_id: parent\.id \}/, 'a new variant names the product whose supplier it takes')

console.log('PASS a hidden supplier never widens a stock change')
