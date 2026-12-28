// The public shop and the till on the same product, one piece, over every kind of saving: 10,000 prices. The till side is its
// own sale quote and basket total, not a copy of the formula.
import assert from 'node:assert/strict'
import { quoteSaleCartLines, posV1BasketTotals } from '../src/components/pos/posCore.ts'
import { posExactRielTender } from '../src/components/pos/posRielCash.ts'
import { buildPortalPricePresentation, formatPortalPrice } from '../src/components/catalog/portalCatalogDisplay.ts'
import { normalizePromotionRule } from '../src/utils/promotionRules.ts'

const RATE = 4100
const till = (product: Record<string, unknown>, rules: never[]) => {
  const quotes = quoteSaleCartLines([{ ...product, quantity: 1, price_mode: 'promotion', cart_line_id: 'a' }] as never, rules, RATE)
  const basket = posV1BasketTotals({ lines: [...quotes.values()], exchangeRate: RATE, discountType: 'fixed', discountPercent: 0, discountUsd: 0, discountKhr: 0, membershipUsd: 0, membershipKhr: 0, taxPercent: 0, feeUsd: 0, customerPaysFee: false })
  return `$${basket.totalUsd.toFixed(2)} / ${posExactRielTender(basket.totalKhr, true)}`
}
const site = (product: Record<string, unknown>, rules: never[]) => buildPortalPricePresentation(product, { priceDisplay: 'BOTH', exchangeRate: RATE }, formatPortalPrice, rules).primaryText.replace(/[,៛]/g, '')

const rule = (fields: Record<string, unknown>) => [normalizePromotionRule({ id: 1, title: 'x', scope_type: 'products', product_ids: [7], is_active: 1, ...fields }, 0)] as never[]
const kinds: Array<[string, Record<string, unknown>, never[]]> = [
  ['no saving', {}, []],
  ['product 10%', { discount_enabled: 1, discount_type: 'percent', discount_percent: 10 }, []],
  ['product 15%', { discount_enabled: 1, discount_type: 'percent', discount_percent: 15 }, []],
  ['product $0.50 off', { discount_enabled: 1, discount_type: 'fixed', discount_amount_usd: 0.5 }, []],
  ['product 2000 riel off', { discount_enabled: 1, discount_type: 'fixed', discount_amount_usd: 0, discount_amount_khr: 2000 }, []],
  ['rule 10%', {}, rule({ rule_type: 'percent_off', percent_off: 10 })],
  ['rule $0.50 off', {}, rule({ rule_type: 'fixed_off', save_usd: 0.5 })],
  ['rule 2000 riel off', {}, rule({ rule_type: 'fixed_off', save_khr: 2000 })],
  ['rule spend 20000 riel save 2000 riel', {}, rule({ rule_type: 'spend_save', min_spend_khr: 20000, save_khr: 2000 })],
  ['rule buy 3, one piece', {}, rule({ rule_type: 'quantity_percent', min_quantity: 3, percent_off: 10 })],
]
for (const [name, fields, rules] of kinds) {
  const differ: string[] = []
  for (let cents = 5; cents <= 5000; cents += 5) {
    const product = { id: 7, selling_price_usd: cents / 100, selling_price_khr: 41000, ...fields }
    const counter = till(product, rules), page = site(product, rules)
    if (page !== counter) differ.push(`$${(cents / 100).toFixed(2)}: website ${page}, till ${counter}`)
  }
  assert.deepEqual(differ.slice(0, 3), [], `${name}: ${differ.length} of 1,000 prices differ`)
}
// A rule listing thousands of products is still quoted.
const long = rule({ rule_type: 'percent_off', percent_off: 10, product_ids: Array.from({ length: 30_000 }, (_, index) => index + 1) })
assert.equal(buildPortalPricePresentation({ id: 7, selling_price_usd: 1.25 }, {}, formatPortalPrice, long).primaryText, '$1.13')

// A riel threshold read against the saved riel price must not cross out a price that did not move.
const unmoved = buildPortalPricePresentation({ id: 7, selling_price_usd: 0.3, selling_price_khr: 100_000 }, { exchangeRate: RATE }, formatPortalPrice, rule({ rule_type: 'spend_save', min_spend_khr: 80_000, save_khr: 2000 }))
assert.equal(unmoved.originalText, '', 'no crossed-out price equal to the price')
// A product priced only in riel takes a dollar saving at the shop's rate, in whole riel.
const riel = (fields: Record<string, unknown>) => buildPortalPricePresentation({ id: 7, selling_price_usd: 0, ...fields }, { priceDisplay: 'KHR', exchangeRate: 4000 }, formatPortalPrice, rule({ rule_type: 'fixed_off', save_usd: 1 })).primaryText.replace(/[,៛]/g, '')
assert.equal(riel({ selling_price_khr: 62_000 }), '58000')
assert.doesNotMatch(buildPortalPricePresentation({ id: 7, selling_price_usd: 0, selling_price_khr: 12_345 }, { priceDisplay: 'KHR', exchangeRate: 4000 }, formatPortalPrice, rule({ rule_type: 'percent_off', percent_off: 10 })).primaryText, /\./, 'riel has no decimals')

console.log('PASS the public shop prices one piece as the till does (10,000 prices)')
