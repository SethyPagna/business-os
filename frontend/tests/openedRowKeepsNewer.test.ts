// A draft typed over a row somebody else changed meanwhile does not write the old price back.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { keepNewerUntouched } from '../src/components/products/helpers/productWriteHelpers.ts'

const opened = { id: 1, updated_at: 'a', selling_price_usd: 5, description: 'old', brand: 'B' }
const current = { id: 1, updated_at: 'b', selling_price_usd: 6, description: 'old', brand: 'C' }
assert.deepEqual(keepNewerUntouched({ selling_price_usd: 5, description: 'mine', brand: 'B' }, opened, current), { selling_price_usd: 6, description: 'mine', brand: 'C' })
assert.equal(keepNewerUntouched({ selling_price_usd: 7 }, opened, current).selling_price_usd, 7)
assert.equal(keepNewerUntouched({ selling_price_usd: 5 }, current, current).selling_price_usd, 5)
// A restored draft: the form states empty figures its own way (0, 'percent', 10), and somebody else set a discount, a
// photo and a stock limit meanwhile. Every field the person left alone takes theirs.
const row = { id: 1, updated_at: 'a', discount_enabled: null, discount_type: null, discount_percent: null, discount_ends_at: null, low_stock_threshold: null, image_path: null, image_gallery: [], name: 'Tea' }
const theirs = { id: 1, updated_at: 'b', discount_enabled: 1, discount_type: 'percent', discount_percent: 20, discount_ends_at: '2026-12-31', low_stock_threshold: 3, image_path: '/a.jpg', image_gallery: ['/a.jpg'], name: 'Tea' }
const draft = { discount_enabled: 0, discount_type: 'percent', discount_percent: 0, discount_ends_at: null, low_stock_threshold: 10, image_path: '', image_gallery: [], name: 'Green tea' }
const { updated_at: _at, id: _id, name: _name, ...kept } = theirs
assert.deepEqual(keepNewerUntouched(draft, row, theirs), { ...kept, name: 'Green tea' })
// The discount is one thing: a person who changed one part of it keeps all of theirs, so a clash is asked, not mixed.
const mine = keepNewerUntouched({ ...draft, discount_percent: 5 }, row, theirs)
assert.deepEqual([mine.discount_percent, mine.discount_enabled, mine.discount_ends_at, mine.low_stock_threshold], [5, 0, null, 3])
// The label belongs to the discount; a free cost typed over an unknown one is a change.
assert.equal(keepNewerUntouched({ discount_label: 'Sale', discount_percent: 0 }, { ...row, discount_label: null }, { ...theirs, discount_label: 'Theirs' }).discount_percent, 0)
assert.equal(keepNewerUntouched({ cost_price_usd: 0 }, { ...row, cost_price_usd: null }, { ...theirs, cost_price_usd: 4 }).cost_price_usd, 0)
assert.equal(keepNewerUntouched({ cost_price_usd: null }, { ...row, cost_price_usd: null }, { ...theirs, cost_price_usd: 4 }).cost_price_usd, 4)
// The same version: the form's way of writing an empty figure is still not a change.
assert.deepEqual(keepNewerUntouched(draft, row, row), { ...draft, discount_enabled: null, discount_type: null, discount_percent: null, low_stock_threshold: null, image_path: null })
assert.match(readFileSync(new URL('../src/components/products/Products.tsx', import.meta.url), 'utf8'), /form = keepNewerUntouched\(form, opened, selected\)/)
console.log('PASS an untouched field keeps the newer value')
// Dollars and riel of one price are one thing: a colleague's riel is never mixed with typed dollars.
assert.equal(keepNewerUntouched({ id: 1, selling_price_usd: 13, selling_price_khr: 40000 }, { id: 1, selling_price_usd: 10, selling_price_khr: 40000 }, { id: 1, selling_price_usd: 10, selling_price_khr: 60000 }).selling_price_khr, 40000)
