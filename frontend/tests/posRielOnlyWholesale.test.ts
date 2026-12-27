// A wholesale price typed only in riel is no wholesale price: the line is sold at the selling price, never at $0.
import assert from 'node:assert/strict'
import { resolveCartPriceValues } from '../src/components/pos/posCore.ts'

const product = { selling_price_usd: 5, selling_price_khr: 20500, wholesale_price_usd: 0, wholesale_price_khr: 12000 }
const values = resolveCartPriceValues(product, 'wholesale', 4100)
assert.equal(values.applied_price_usd, 5)
assert.equal(values.price_mode, 'selling')
assert.equal(resolveCartPriceValues({ ...product, wholesale_price_usd: 3 }, 'wholesale', 4100).applied_price_usd, 3)
console.log('PASS a riel-only wholesale price never sells a line at $0')
