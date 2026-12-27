// A variant at 0 dollars carries no riel price of its parent, so it can be saved.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { variantRielPrice } from '../src/utils/pricing.ts'

assert.equal(variantRielPrice(0, 5, 20500, 4100), 0)
assert.equal(variantRielPrice(5, 5, 20500, 4100), 20500)
assert.equal(variantRielPrice(2, 5, 20500, 4100), 8200)
assert.equal(variantRielPrice(0, 0, 20000, 4100), 0)
const form = readFileSync(new URL('../src/components/products/forms/VariantFormModal.tsx', import.meta.url), 'utf8')
assert.doesNotMatch(form, /parseNumericInput\(form\.(selling|wholesale)_price_khr\)/)
console.log('PASS a variant riel price follows its dollar price')
