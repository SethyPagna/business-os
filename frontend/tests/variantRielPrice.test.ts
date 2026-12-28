// A variant at 0 dollars carries no riel price of its parent, so it can be saved.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { variantRielPrice, variantWholesaleRiel } from '../src/utils/pricing.ts'

assert.equal(variantRielPrice(0, 5, 20500, 4100), 0)
assert.equal(variantRielPrice(5, 5, 20500, 4100), 20500)
assert.equal(variantRielPrice(2, 5, 20500, 4100), 8200)
assert.equal(variantRielPrice(0, 0, 20000, 4100), 0)
const form = readFileSync(new URL('../src/components/products/forms/VariantFormModal.tsx', import.meta.url), 'utf8')
assert.doesNotMatch(form, /parseNumericInput\(form\.(selling|wholesale)_price_khr\)/)
// The Wholesale (KHR) box: what is typed there is saved; untouched, it follows the dollar price.
assert.equal(variantWholesaleRiel('16000', 4, 0, 0, 4100), 16000)
assert.equal(variantWholesaleRiel('', 4, 0, 0, 4100), 0)
assert.equal(variantWholesaleRiel(null, 4, 0, 0, 4100), 16400)
assert.equal(variantWholesaleRiel(null, 0, 0, 20000, 4100), 0)
assert.doesNotMatch(form, /wholesale_price_khr: rielFor\(/)
console.log('PASS a variant riel price follows its dollar price')
