// A text of several sentences is shown numbered, one per row (owner, 25 Dec 2026). This is the one splitter: what ends a sentence, and what only looks like it.
// Run: node tests/sentences.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { splitSentences } from '../src/utils/sentences.ts'

const one = (text: string) => assert.deepEqual(splitSentences(text), [text], `one sentence: ${text}`)
const two = (text: string, first: string, second: string) => assert.deepEqual(splitSentences(text), [first, second], `two sentences: ${text}`)

// ---- English: . ! ? followed by a space and a capital letter or a digit ----
two('You counted this. Another person approves.', 'You counted this.', 'Another person approves.')
two('Saved! Open the list.', 'Saved!', 'Open the list.')
two('Delete it? This cannot be undone.', 'Delete it?', 'This cannot be undone.')
two('Stock changed. 2 products need a new count.', 'Stock changed.', '2 products need a new count.')
two('Press "Save." Then close.', 'Press "Save."', 'Then close.')
two('The file was read (all rows). "Name" is missing.', 'The file was read (all rows).', '"Name" is missing.')
assert.deepEqual(splitSentences('One. Two. Three.'), ['One.', 'Two.', 'Three.'])
assert.deepEqual(splitSentences('  One.   Two.  '), ['One.', 'Two.'], 'spaces around the parts are dropped')
two('Loading... Please wait.', 'Loading...', 'Please wait.')

// ---- what is not an end ----
one('Total 3.5 kg of 4.25 kg')
one('Price $1.50 each, $2,000.75 in all')
one('Receipt No. 1 was voided')
one('Use a code, e.g. ABC-1, on every line')
one('Keep one, i.e. The first')
one('Import report.v2.xlsx again')
one('Open www.leangbeauty.com/a.b?c=1 in a browser')
one('Closed at 10.30 and reopened at 9 a.m. Monday')
one('Sold to Dr. Sok at St. John Market')
one('Signed by K. Sethy and Mr. A. Chan')
one('Max. 5 photos, min. 1 photo, approx. 2 MB')
one('Compare Old Shop vs. New Shop')
one('1. Scan the barcode')
one('lowercase after a dot. is not a new sentence')
one('What?!')
one('')

// ---- Khmer: ។ ! ? end a sentence, with or without a space ----
two('អ្នកបានរាប់កិច្ចការនេះ។ អ្នកផ្សេងត្រូវអនុម័ត។', 'អ្នកបានរាប់កិច្ចការនេះ។', 'អ្នកផ្សេងត្រូវអនុម័ត។')
two('មិនទាន់បានដាក់ស្នើទេ។ស្តុកបានផ្លាស់ប្តូរ។', 'មិនទាន់បានដាក់ស្នើទេ។', 'ស្តុកបានផ្លាស់ប្តូរ។')
two('លុបវាឬ? មិនអាចត្រឡប់វិញបានទេ។', 'លុបវាឬ?', 'មិនអាចត្រឡប់វិញបានទេ។')
two('រួចរាល់! បើកបញ្ជី។', 'រួចរាល់!', 'បើកបញ្ជី។')
one('ការរាប់ត្រឹមត្រូវ។')
one('ទឹកអប់ ក្រែម ។ល។ ទាំងអស់')
one('តម្លៃ 1.50 ដុល្លារ')

// ---- names and short forms with dots (review, 25 Dec 2026): toasts and confirm questions carry what people typed ----
for (const name of ['L.A. Girl Cambodia', 'e.l.f. Halo Glow: Choose a received date first', 'E.L.F. Lipstick', 'A.H.C. Eye Cream', 'U.S. Dollar', 'P.S. Call the shop', 'Vit. C Serum', 'Vol. 2 is out',
  'Ltd. Edition set', 'Tel. 012 345 678', 'eg. Box of 12', 'No. 7 Powder', 'ក្រែម (ឧ. Shop)']) one(name)

// ---- an end inside an open bracket or quotation mark, or inside an address, ends nothing ----
two('Delete promotion "Vit. C Week"? Prices return to normal.', 'Delete promotion "Vit. C Week"?', 'Prices return to normal.')
one('Transfer 3 pcs of "L.A. Girl Pro Conceal" from Shop to Warehouse?')
one('Delete “Glow. Night set” from the list?')
one('Exchange Rate (1 USD = ? KHR)')
one('Rows [first. Second] are skipped')
one('«ក។» រួច')
one('បញ្ចូល https://... URL')
two('Saved (all rows). Next one.', 'Saved (all rows).', 'Next one.')

// ---- the pack values the review found cut inside a sentence, and the one that broke once its value was filled in ----
const km = JSON.parse(fs.readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>
const en = JSON.parse(fs.readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const rows = (text: string, count: number) => assert.equal(splitSentences(text).length, count, `${count} row(s): ${splitSentences(text).join(' | ')}`)
rows(en.exchange_rate, 1)
const KM_ROWS: Record<string, number> = { exchange_rate: 1, csv_info_batch: 6, branch_stat_in_stock_detail: 1, branch_stock_in_detail: 1, brand_name_example_placeholder: 1, csv_info_image_naming: 2,
  fee_sale_id_placeholder: 1, location_placeholder: 1, print_page_size_mode_driver_forms_desc: 2, rfd_item_qty: 1, sync_enter_url: 1, receipt_preview_dialog_paper_hint: 2, receipt_preview_mode_troubleshoot: 3 }
for (const [key, count] of Object.entries(KM_ROWS)) rows(km[key], count)
rows(km.print_driver_forms_dialog_note.replaceAll('{width}', '72'), 2)

console.log('PASS sentences')
