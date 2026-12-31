import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  fillCount, importApprovalAnswers, importApprovalErrorText, importFieldLabel, importFieldValue, importPlanNeedsALook, importPlanNeedsAYes, importQuantityText, isImportReadAgain, readImportPlan, type ImportPlan,
} from '../src/components/imports/importPlan.ts'

// The step before an import is applied: when a person has to look, what is read from the server, and the words in both languages.
const read = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8')
const packs = { en: JSON.parse(read('../src/lang/en.json')), km: JSON.parse(read('../src/lang/km.json')) } as Record<string, Record<string, string>>
const none: ImportPlan = { lines: [], lineCount: 0, totals: { from: 0, to: 0 }, zero: { count: 0, key: '', lines: [] }, refused: { count: 0, rows: [] }, fields: [], created: 4 }
const line = { productId: 1, name: 'Night Cream', branch: 'Shop', from: 12, to: 22 }

assert.equal(importPlanNeedsALook(null), false, 'an older server has no plan: the import goes on as before')
assert.equal(importPlanNeedsALook(none), false, 'only new products: nothing to look at')
for (const [why, plan] of Object.entries({
  'stock changes': { ...none, lines: [line], lineCount: 1 },
  'a product goes to 0': { ...none, zero: { count: 1, key: 'k', lines: [{ ...line, to: 0 }] } },
  'a row is left out': { ...none, refused: { count: 1, rows: [{ rowNumber: 3 }] } },
  'a detail changes': { ...none, fields: [{ field: 'selling_price_usd', count: 1, examples: [] }] },
  'typed values stay unused': { ...none, unused: [{ field: 'category', count: 1, examples: [{ name: 'Night Cream', from: 'Skin', to: 'Hair' }] }] },
  'the same file was imported before': { ...none, sameFile: { id: 'job-1', at: '2026-12-27T17:30:00.000Z', by: 'Dara' } },
})) assert.equal(importPlanNeedsALook(plan), true, why)
const again = { ...none, sameFile: { id: 'job-1', at: '2026-12-27T17:30:00.000Z', by: 'Dara' } }
assert.equal(importPlanNeedsAYes(again), true, 'also a file that was sent to apply by itself')
assert.deepEqual(importApprovalAnswers(again, 'k'), { confirmZeroKey: 'k', confirmSameFile: 'job-1' })
assert.deepEqual([importApprovalAnswers(none, ''), importApprovalAnswers(null, '')], [{}, {}])

assert.equal(readImportPlan({ plan: none }), none)
for (const answer of [null, {}, { plan: null }, { plan: {} }, { plan: { lines: [] } }]) assert.equal(readImportPlan(answer), null, JSON.stringify(answer))

assert.equal(importQuantityText(1200), '1,200')
assert.equal(importQuantityText(1.125), '1.125')
assert.equal(fillCount('{count} of {other}', { count: 3 }), '3 of {other}')

for (const [language, pack] of Object.entries(packs)) {
  const seen: string[] = []
  const translate = (key: string, fallback: string) => {
    assert.ok(pack[key], `${language}: ${key} is in the pack`)
    if (language === 'en' && key !== 'import_apply_failed') assert.ok(fallback, key)
    seen.push(key)
    return pack[key]
  }
  // Every field the server compares has its own name here, never a column code.
  const compared = /SHOWN_FIELDS[^=]*= \[([\s\S]*?)\]/.exec(read('../../cloudflare/src/lib/importStockPlan.ts'))?.[1].match(/'(\w+)'/g)?.map((name) => name.slice(1, -1)) || []
  assert.ok(compared.length >= 20, `the server's field list was read: ${compared.length}`)
  for (const field of compared) assert.ok(!importFieldLabel(field, translate).includes('_'), `${language}: ${field}`)
  assert.equal(new Set(seen).size, compared.length, `${language}: no two fields share a name`)
  // The words that say what to choose name the choices as the window shows them.
  for (const choice of [pack.product_detail_use_file, pack.csv_mode_replace_columns_title]) assert.ok(pack.import_plan_unused_why.includes(`"${choice}"`), `${language}: ${choice}`)
  assert.equal(importFieldLabel('stock_quantity', translate), pack.import_unused_stock)
  assert.equal(importFieldValue('category', '', translate), pack.import_plan_empty)
  assert.equal(importFieldValue('discount_enabled', 0, translate), pack.no)
  assert.equal(importFieldValue('categories', 'Skin||Gift', translate), 'Skin, Gift')
  for (const code of ['import_stock_to_zero', 'import_read_again', 'import_rows_again']) {
    assert.equal(importApprovalErrorText(Object.assign(new Error('server words'), { code }), translate), pack[code])
  }
  // A stock sheet that raises prices names its lines; a products file is refused as a whole, in the words the request already carries.
  const priceRefusal = (params?: object) => Object.assign(new Error('server words'), { code: 'product_price_edit_required', params })
  assert.equal(importApprovalErrorText(priceRefusal({ row_numbers: '2, 4' }), translate), pack.import_price_rows.replace('{row_numbers}', '2, 4'))
  assert.equal(importApprovalErrorText(priceRefusal(), translate), 'server words')
  const sameFile = importApprovalErrorText(Object.assign(new Error('server words'), { code: 'import_same_file', params: { date: '2026-12-28 00:30', person: 'Dara' } }), translate)
  assert.ok(sameFile.includes('2026-12-28 00:30') && sameFile.includes('Dara') && !sameFile.includes('{'), sameFile)
  const running = importApprovalErrorText(Object.assign(new Error('server words'), { code: 'import_sheet_running', params: { date: '2026-12-28 00:30', person: 'Dara', file: 'count.csv' } }), translate)
  assert.equal(running, fillCount(pack.import_sheet_running, { date: '2026-12-28 00:30', person: 'Dara', file: 'count.csv' }))
  assert.equal(importApprovalErrorText(new Error('server words'), translate), 'server words')
}

// Every window that applies an import shows the step, and none of them can pass the list of products that go to 0.
for (const [file, button] of Object.entries({
  '../src/components/imports/ServerImportReviewScreen.tsx': /disabled=\{approving \|\| (?:loadingRows \|\| )?zeroOpen\}/g,
  '../src/components/products/import/ProductServerImportReviewScreen.tsx': /disabled=\{[^}]*zeroOpen[^}]*\}/g,
  '../src/components/imports/ImportWaiting.tsx': /disabled=\{approving \|\| zeroOpen \|\| !plan\}/g,
  '../src/components/products/import/DatedStockReconciliationModal.tsx': /disabled=\{working \|\| zeroOpen\}/g,
})) {
  const source = read(file)
  assert.match(source, /<ImportStockPlan /, `${file} shows the step`)
  assert.ok((source.match(button) || []).length >= 1, `${file}: the button that applies waits for the yes`)
}
// Rows an earlier import wrote: the person sees them first, and each window can have them written again. The server then reads the
// file once more, and the window follows it instead of closing.
const known = { ...none, known: { count: 1, imports: [{ id: 'job-1', at: '2026-12-27T17:30:00', by: 'Dara', count: 1 }], rows: [{ rowNumber: 2, name: 'Night Cream', id: 'job-1' }] } }
assert.deepEqual([importPlanNeedsALook(known), importPlanNeedsAYes(known), importApprovalAnswers(known, '')], [true, true, {}])
assert.deepEqual(['import_read_again', 'import_rows_again', 'import_same_file'].map((code) => isImportReadAgain({ code })), [true, true, false])
for (const file of ['../src/components/imports/ServerImportReviewScreen.tsx', '../src/components/products/import/ProductServerImportReviewScreen.tsx', '../src/components/imports/ImportWaiting.tsx']) {
  assert.match(read(file), /onWriteAgain=\{\(\) => void (?:confirm\(\{ writeAgain: true \}\)|approve\(true\))\}/, file)
  assert.match(read(file), /importApprovalAnswers\(plan, zeroConfirmed\), writeAgain \}\)/, file)
  if (!file.endsWith('ImportWaiting.tsx')) assert.match(read(file), /if \(isImportReadAgain\(error\)\) \{\s*autoAttemptedRef\.current = false\s*setStatus\('queued'\)/, file)
}
for (const file of ['../src/components/imports/ServerImportReviewScreen.tsx', '../src/components/products/import/ProductServerImportReviewScreen.tsx']) {
  assert.match(read(file), /if \(status !== 'awaiting_review' \|\| !planReady \|\| needsALook\) return/, `${file}: nothing is applied by itself before the plan was read`)
}
console.log('PASS the step before an import: when to look, field names and refusals in both languages, every window waits for the yes')
