import assert from 'node:assert/strict'
import fs from 'node:fs'
import { IMPORT_ROW_CODES, importRowDetailText, importRowMessageText, importWarningText } from '../src/components/imports/importRowText.ts'
import { localizeBranchRuleError } from '../src/api/branchRuleErrors.ts'
const km = JSON.parse(fs.readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8'))
const translate = (key: string, fallback: string) => km[key] || fallback
const codes = ['stock_session_query_budget_exceeded', 'customer_return_over_plan_budget', 'stock_import_unit_over_tier_budget', 'stock_import_reconcile_over_tier_budget', 'import_queue_required']
for (const code of codes) {
  assert.ok(km[code], code)
  assert.equal(importRowDetailText({ code, message: 'Saved Worker English' }, translate), km[code])
  assert.equal(localizeBranchRuleError(`${code}: Saved Worker English`, key => km[key]), km[code])
}
assert.equal(importRowMessageText('Unexpected vendor failure', translate, 'vendor_unknown'), 'Unexpected vendor failure')
assert.equal(localizeBranchRuleError('vendor_unknown: original detail', key => km[key]), 'vendor_unknown: original detail')
assert.equal(importRowMessageText('Enter a shop, warehouse or store quantity. Other detail.', translate), `${km.stock_import_quantity_required} Other detail.`)
assert.equal(importWarningText({ code: 'stock_import_branch_routing', message: 'Original', params: {} }, translate), 'Original')
assert.equal(importWarningText({ code: 'stock_import_branch_routing', message: 'Original', params: {branch:'LC',columns:'A + B',total:4} }, translate), km.stock_import_branch_routing.replace('{branch}','LC').replace('{columns}','A + B').replace('{total}','4'))
console.log('PASS Khmer saved row/job codes; unknown errors and existing warning details retained')

// The inventory import's own row sentences (cloudflare/src/lib/importEngine.ts): a coded row with the values its sentence
// names is restated from the pack key named after the code; anything less keeps the Worker's English.
const en = JSON.parse(fs.readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8'))
const holders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
for (const [code, specs] of Object.entries(IMPORT_ROW_CODES)) for (const spec of specs) {
  assert.ok(typeof km[spec.key] === 'string' && typeof en[spec.key] === 'string', `${spec.key} is in both packs`)
  assert.ok(/[\u1780-\u17FF]/.test(km[spec.key]) && km[spec.key] !== en[spec.key], `${spec.key}: the Khmer is Khmer`)
  assert.deepEqual(holders(km[spec.key]), holders(en[spec.key]), `${spec.key}: Khmer and English name the same placeholders`)
  for (const name of holders(en[spec.key])) assert.ok(spec.params.includes(name), `${code}: placeholder {${name}} is one of the params the Worker sends`)
}
const stock = { onHand: 4, branch: 'LC Store', quantity: 6 }
assert.equal(importRowDetailText({ code: 'import_insufficient_branch_stock', params: stock, message: 'Only 4 on hand at LC Store -- cannot remove 6.' }, translate),
  'នៅ LC Store មានតែ 4 ក្នុងស្តុក — មិនអាចដកចេញ 6 បានទេ។')
assert.equal(importRowDetailText({ code: 'import_insufficient_branch_stock', params: { ...stock, afterEarlierRows: 1 }, message: 'Worker English' }, translate),
  'នៅ LC Store មានតែ 4 ក្នុងស្តុក បន្ទាប់ពីជួរដេកមុននេះ — មិនអាចដកចេញ 6 បានទេ។')
assert.equal(importRowDetailText({ code: 'import_insufficient_branch_stock', params: { ...stock, onHand: 0 }, message: 'x' }, translate).includes(' 0 '), true, 'a zero is a value, not a missing param')
assert.equal(importRowDetailText({ code: 'import_insufficient_branch_stock', params: { onHand: 4, branch: 'LC Store' }, message: 'Worker English' }, translate), 'Worker English', 'a missing param keeps the Worker English')
assert.equal(importRowDetailText({ code: 'import_insufficient_branch_stock', message: 'Only 4 on hand at LC Store -- cannot remove 6.' }, translate), 'Only 4 on hand at LC Store -- cannot remove 6.', 'a row saved before params existed keeps the Worker English')
assert.equal(importRowDetailText({ code: 'import_duplicate_count_row', params: { row: 3, branch: 'LC Store' }, message: 'x' }, translate), km.import_duplicate_count_row.replace('{row}', '3').replace('{branch}', 'LC Store'))
assert.equal(importRowDetailText({ code: 'import_mixed_direction_rows', params: { product: 'Rose Toner', branch: 'LC Store' }, message: 'x' }, translate), km.import_mixed_direction_rows.replace('{product}', 'Rose Toner').replace('{branch}', 'LC Store'))
// A product or branch name that reads like a placeholder is printed as it is, in one pass.
assert.equal(importRowDetailText({ code: 'import_mixed_direction_rows', params: { product: '{branch}', branch: 'LC Store' }, message: 'x' }, translate),
  km.import_mixed_direction_rows.replace(/\{(\w+)\}/g, (_token: string, name: string) => ({ product: '{branch}', branch: 'LC Store' } as Record<string, string>)[name]))
// The field a product was matched on is a word of the language.
const matched = (field: string) => importRowDetailText({ code: 'inventory_import_match_many_products', params: { field, value: 'DUP-1', count: 2 }, message: 'x' }, translate)
assert.ok(matched('sku').startsWith(`${km.sku} "DUP-1"`) && matched('barcode').startsWith(`${km.barcode} "DUP-1"`), 'sku and barcode are named in Khmer')
assert.equal(importRowDetailText({ code: 'inventory_import_product_not_found', message: 'Product not found for sku/barcode' }, translate), km.inventory_import_product_not_found, 'a coded row with no params needs none')
assert.equal(importRowDetailText({ code: 'inventory_import_zero_receipt', message: 'x' }, translate), km.inventory_import_zero_receipt)
// B-C7: a contacts import row that changes nothing is a skip with this code; the review restates it in either language.
assert.equal(importRowDetailText({ code: 'contact_import_unchanged', params: {}, message: 'No changes: this row already matches the record on file.' }, translate), km.contact_import_unchanged)
assert.equal(importRowDetailText({ code: 'contact_import_unchanged', params: {}, message: 'No changes: this row already matches the record on file.' }, (key: string, fallback: string) => en[key] || fallback), en.contact_import_unchanged)
// A contact has room for three options: the row that does not fit is refused, with what to do.
assert.equal(importRowDetailText({ code: 'contact_address_no_place', params: {}, message: 'x' }, translate), km.contact_address_no_place)
assert.equal(importRowDetailText({ code: 'contact_phone_in_row', params: { row: 3, name: 'Dara' }, message: 'x' }, translate), km.contact_phone_in_row.replace('{row}', '3').replace('{name}', 'Dara'))
assert.equal(importRowDetailText({ code: 'contact_options_too_many', params: { count: 4, limit: 3 }, message: 'x' }, translate), km.contact_options_too_many.replace('{count}', '4').replace('{limit}', '3'))
assert.equal(importRowDetailText({ code: 'inventory_import_vendor_unknown', params: { a: 1 }, message: 'Unexpected vendor failure' }, translate), 'Unexpected vendor failure', 'an unknown code keeps its message')
// The English UI shows the pack text, which is the Worker's sentence word for word.
const english = (key: string, fallback: string) => en[key] || fallback
assert.equal(importRowDetailText({ code: 'import_duplicate_count_row', params: { row: 3, branch: 'LC Store' }, message: 'x' }, english),
  'Row 3 already counts this product at LC Store. Keep one count per product and branch.')
console.log('PASS inventory import row codes restated in Khmer from params; missing params, old rows and unknown codes keep the Worker English')

// The unified stock import's own sentences (cloudflare/src/lib/stockActionImport.ts), found in the joined row message. The
// Worker's real text is pinned to the pack English by cloudflare/scripts/test-stock-import-row-sentences-pure.cjs.
const fill = (text: string, values: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (_token: string, name: string) => String(values[name]))
const batchEnglish = 'Received date "SHIP-1" belongs to 2 matching product rows; choose the exact row.'
assert.equal(importRowMessageText(batchEnglish, translate), fill(km.stock_import_batch_ambiguous, { batch: 'SHIP-1', count: 2 }))
assert.equal(importRowMessageText(batchEnglish, english), batchEnglish, 'the English UI reads the Worker sentence word for word')
const severalEnglish = 'Name/barcode match 3 product rows; merge the exact duplicates before importing.'
assert.equal(importRowMessageText(severalEnglish, translate), fill(km.stock_import_match_several_rows, { count: 3 }))
assert.equal(importRowMessageText(severalEnglish, english), severalEnglish)
const barcodeEnglish = 'Barcode 8851234567890 matches 2 products; add the product name so the right row is chosen.'
assert.equal(importRowMessageText(barcodeEnglish, translate), fill(km.stock_import_barcode_matches_several, { barcode: '8851234567890', count: 2 }))
assert.equal(importRowMessageText(barcodeEnglish, english), barcodeEnglish)
// A name with a full stop in it, and the kept product named twice.
const mergedValues = { name: 'Dr. Balm (885001)', kept: 'St. Ives Cream (885002)' }
assert.equal(importRowMessageText(fill(en.stock_import_count_of_merged, mergedValues), translate), fill(km.stock_import_count_of_merged, mergedValues))
const sharedValues = { barcode: '885002', product: 'St. Ives Cream', name: 'Dr. Balm' }
assert.equal(importRowMessageText(fill(en.stock_import_barcode_of_other, sharedValues), translate), fill(km.stock_import_barcode_of_other, sharedValues))
// Beside another sentence in the joined message, and with a value that reads like a placeholder: restated in place, in one pass.
assert.equal(importRowMessageText(`Name or barcode is required. Barcode {count} matches 2 products; add the product name so the right row is chosen.`, translate),
  `${km.stock_import_name_or_barcode_required} ${fill(km.stock_import_barcode_matches_several, { barcode: '{count}', count: 2 })}`)
assert.equal(importRowMessageText('Date must be mm/dd/yyyy (month first, as this column has always been) or yyyy-mm-dd.', translate), km.stock_import_date_invalid)
// What the writers of a day of sales and of a sales file refuse; the same sentences are in their source.
const writer = ['stockActionCommit', 'salesImportPresent', 'importRowsWritten'].map((name) => fs.readFileSync(new URL(`../../cloudflare/src/lib/${name}.ts`, import.meta.url), 'utf8')).join('\n')
for (const [code, inSource] of [['sales_import_receipt_present', ' is already in the shop.'], ['sales_import_receipt_differs', ' is already in the shop with other content. Nothing was written. If it is another sale, change its number in the file, for example add the month.']] as const) {
  const [params, sentence] = [{ receipt: '20261105-100000' }, fill(en[code], { receipt: '20261105-100000' })]
  assert.ok(writer.includes(`'${code}'`) && writer.includes(`\${receipt}${inSource}\``) && sentence.endsWith(inSource), code)
  assert.equal(importRowMessageText(sentence, translate, code, params), fill(km[code], params))
}
for (const [key, values, inSource] of [
  ['stock_import_row_short', { row: 5 }, 'takes out more than is in stock. This action was not written.'],
  ['stock_import_row_date_unknown', { row: 5 }, ': this received date was not found.'],
  ['sales_import_receipt_arrived', { receipt: '20261105-100000' }, ' came into the shop while this file was applied. Nothing was written for it. Import the file again.'],
  ['stock_import_row_after_refused', { row: 5 },' counts the same product earlier and was not written, so this count was not written either.'],
  ['stock_import_numbered_sale_full', { count: 8 }, 'products. Use one more number for the rest.'],
  ['stock_import_day_full', { count: 700, limit: 600 }, 'for one day. Put the rest in another file.'],
] as const) {
  const sentence = fill(en[key], values)
  assert.ok(writer.includes(inSource) && sentence.endsWith(inSource), key)
  assert.deepEqual([importRowMessageText(sentence, english), importRowMessageText(sentence, translate)], [sentence, fill(km[key], values)], key)
}
for (const [code, params] of [
  ['sales_import_sale_present', { receipt: '20261105-100000' }], ['sales_import_number_on_two_dates', { receipt: '1', row: 3 }], ['sales_import_line_without_receipt', { row: 2 }],
  ['sales_import_line_with_own_date', { row: 3, receipt: 'B1' }], ['import_row_written_before', { date: '2026-12-27 21:00', person: 'Dara' }],
] as const) {
  assert.ok(writer.includes(`'${code}'`) && writer.includes(en[code].replace(/\{(\w+)\}/g, (_token: string, name: string) => `\${${name}}`)), code)
  assert.equal(importRowMessageText(fill(en[code], params), translate, code, params), fill(km[code], params))
}
// A file with too many rows is refused as a whole; the job's own reason, which the tracker shows in the person's language.
const engine = fs.readFileSync(new URL('../../cloudflare/src/lib/importEngine.ts', import.meta.url), 'utf8')
const tooLong = engine.match(/const IMPORT_FILE_TOO_LONG = '([^']+)'/)?.[1] ?? ''
assert.deepEqual([importRowMessageText(tooLong, english), importRowMessageText(tooLong, translate)], [tooLong, km.import_file_too_long.replaceAll('{limit}', '25,000')])
assert.match(fs.readFileSync(new URL('../src/components/shared/BackgroundImportTracker.tsx', import.meta.url), 'utf8'), /const lastError = importRowMessageText\(String\(job\.last_error \|\| ''\)\.trim\(\), /)
// A count of a past day that is smaller than what went out since (the sentence itself: test-stock-import-row-sentences-pure.cjs).
const since = { product: 'Night Cream', branch: 'LC Store', count: '3', date: '2026-12-27', out: '5' }
assert.equal(importRowMessageText(fill(en.dated_count_sold_since, since), translate), fill(km.dated_count_sold_since, since))
// The date reader's two refusals say in the pack's English what the Worker says (cloudflare/src/lib/importDates.ts).
const dates = fs.readFileSync(new URL('../../cloudflare/src/lib/importDates.ts', import.meta.url), 'utf8')
for (const part of ['The date "', '" cannot be read. Write it as year-month-day, for example 2027-01-31.']) assert.ok(dates.includes(part) && en.import_date_unreadable.includes(part), part)
// A saved contact keeps the day it was added: the file's date is named, on the row and in the review table alike.
assert.ok(engine.includes('" cannot be read and is not used. A saved contact keeps the day it was added.') && en.contact_date_not_used.endsWith('" cannot be read and is not used. A saved contact keeps the day it was added.'))
for (const row of [{ code: 'contact_date_not_used', params: { value: 'soon' }, message: 'x' }, { message: null, warnings: [{ kind: 'other', code: 'contact_date_not_used', params: { value: 'soon' }, message: 'x' }] }]) {
  assert.equal(importRowDetailText(row, translate), fill(km.contact_date_not_used, { value: 'soon' }))
}
for (const [code, key] of [['import_name_missing', 'name_required'], ['masked_phone_input', 'masked_phone_input']]) {
  assert.ok(engine.includes(`code: '${code}'`), code)
  assert.equal(importRowDetailText({ code, params: null, message: 'x' }, translate), km[key])
}
assert.ok(dates.includes('Write it as year-month-day.') && en.import_date_unclear.endsWith('Write it as year-month-day.'))
assert.equal(importRowDetailText({ code: 'import_date_unclear', params: { value: '03/04/2026', first: '2026-04-03', second: '2026-03-04' }, message: 'x' }, translate),
  fill(km.import_date_unclear, { value: '03/04/2026', first: '2026-04-03', second: '2026-03-04' }))
// The numeric-parse sentences carry a per-field name from the shared parser and stay as the Worker wrote them.
assert.equal(importRowMessageText('Invalid shop quantity', translate), 'Invalid shop quantity')
console.log('PASS unified stock import row sentences restated in Khmer in place; the English UI and unknown sentences are unchanged')
