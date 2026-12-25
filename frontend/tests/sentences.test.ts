// A text of several sentences is shown numbered, one per row (owner, 25 Dec 2026). This is the one splitter: what ends a sentence, and what only looks like it.
// Run: node tests/sentences.test.ts
import assert from 'node:assert/strict'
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

console.log('PASS sentences')
