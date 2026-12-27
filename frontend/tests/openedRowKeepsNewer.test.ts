// A draft typed over a row somebody else changed meanwhile does not write the old price back.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { keepNewerUntouched } from '../src/components/products/helpers/productWriteHelpers.ts'

const opened = { id: 1, updated_at: 'a', selling_price_usd: 5, description: 'old', brand: 'B' }
const current = { id: 1, updated_at: 'b', selling_price_usd: 6, description: 'old', brand: 'C' }
assert.deepEqual(keepNewerUntouched({ selling_price_usd: 5, description: 'mine', brand: 'B' }, opened, current), { selling_price_usd: 6, description: 'mine', brand: 'C' })
assert.equal(keepNewerUntouched({ selling_price_usd: 7 }, opened, current).selling_price_usd, 7)
assert.equal(keepNewerUntouched({ selling_price_usd: 5 }, current, current).selling_price_usd, 5)
assert.match(readFileSync(new URL('../src/components/products/Products.tsx', import.meta.url), 'utf8'), /form = keepNewerUntouched\(form, opened, selected\)/)
console.log('PASS an untouched field keeps the newer value')
