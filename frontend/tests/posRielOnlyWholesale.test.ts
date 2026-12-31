// A wholesale price typed only in riel is no wholesale price: the line is sold at the selling price, never at $0.
import assert from 'node:assert/strict'
import type { PromotionRule } from '../src/utils/promotionRules.ts'
import { addsNothingForWantOfDollars, applyWholesaleAutoPricing, quoteSaleCartLines, repricePromotionCartLines, resolveCartPriceValues } from '../src/components/pos/posCore.ts'

const product = { selling_price_usd: 5, selling_price_khr: 20500, wholesale_price_usd: 0, wholesale_price_khr: 12000 }
const values = resolveCartPriceValues(product, 'wholesale', 4100)
assert.equal(values.applied_price_usd, 5)
assert.equal(values.price_mode, 'selling')
assert.equal(resolveCartPriceValues({ ...product, wholesale_price_usd: 3 }, 'wholesale', 4100).applied_price_usd, 3)
// The warning speaks only for a product with no dollar price; a 100% promotion on a priced one is not that.
assert.equal(addsNothingForWantOfDollars({ selling_price_usd: 0, selling_price_khr: 20500 }, 0), true)
assert.equal(addsNothingForWantOfDollars({ selling_price_usd: 5, selling_price_khr: 20500 }, 0), false)
assert.equal(addsNothingForWantOfDollars({ selling_price_usd: 0, selling_price_khr: 20500 }, 4), false)
// The price is taken away while the product stands in a basket at that price, and the cashier presses Review prices.
const inBasket = { id: 7, cart_line_id: 'a', quantity: 2, price_mode: 'wholesale', selling_price_usd: 10, wholesale_price_usd: 8, applied_price_usd: 8 }
assert.equal(quoteSaleCartLines([inBasket], [], 4100).get('a')!.total_usd, 16)
for (const gone of [0, null]) {
  const reviewed = { ...inBasket, pricing_product: { id: 7, selling_price_usd: 10, wholesale_price_usd: gone } }
  const quote = quoteSaleCartLines([reviewed], [], 4100).get('a')!
  assert.deepEqual([quote.pricing_source, quote.total_usd], ['selling', 20])
  const [line] = repricePromotionCartLines([reviewed], [], 4100, 1).cart
  assert.deepEqual([line.price_mode, line.applied_price_usd, line.total_usd], ['selling', 10, 20], 'the basket shows it as sold at the selling price')
}
// A price that runs today comes before the selling price, as everywhere in the till.
const onOffer = { ...inBasket, pricing_product: { id: 7, selling_price_usd: 10, wholesale_price_usd: 0, discount_enabled: 1, discount_type: 'percent', discount_percent: 20 } }
const offered = quoteSaleCartLines([onOffer], [], 4100).get('a')!
assert.deepEqual([offered.pricing_source, offered.total_usd], ['promotion', 16])
assert.equal(repricePromotionCartLines([onOffer], [], 4100, 1).cart[0].price_mode, 'promotion')
assert.equal(quoteSaleCartLines([{ ...onOffer, price_mode: 'selling' }], [], 4100).get('a')!.total_usd, 20, 'a line the cashier put at the selling price stays there')
// A promotion over more goods counts the line that is paid for as well, so such a line stays in the promotion while it runs.
{
  const rule = (fields: Record<string, unknown>) => ({ id: 1, title: 'Deal', show_title: true, is_active: true, scope_type: 'products', product_ids: [7, 8], min_quantity: 0, min_spend_usd: 0, min_spend_khr: 0, percent_off: 0, save_usd: 0, save_khr: 0, ...fields }) as unknown as PromotionRule
  const fallen = (id: number, price: number, quantity: number) => ({ id, cart_line_id: `l${id}`, quantity, price_mode: 'wholesale', pricing_product: { id, selling_price_usd: price, wholesale_price_usd: 0 } })
  const pays = (cart: any[], rules: PromotionRule[]) => [...quoteSaleCartLines(cart, rules, 4100).values()].reduce((sum, line) => sum + line.total_usd, 0)
  const nextFree = rule({ rule_type: 'next_item', min_quantity: 1, percent_off: 100 }), threeSaveSix = rule({ rule_type: 'quantity_save', min_quantity: 3, save_usd: 6 })
  assert.equal(pays([fallen(7, 10, 1), fallen(8, 5, 1)], [nextFree]), 10, 'buy one, the next is free')
  assert.equal(pays([fallen(7, 10, 1), { ...fallen(8, 5, 1), price_mode: 'promotion' }], [nextFree]), 10)
  const two = fallen(7, 10, 2), shown = repricePromotionCartLines([two as any], [threeSaveSix], 4100, 1).cart[0]
  assert.equal(pays([{ ...shown, quantity: 3 }], [threeSaveSix]), 24, 'two in the basket, then the third that earns the promotion')
}
// Then nothing in the till offers that price any more: the chip on the line goes, and so does its mark; the rule for larger amounts leaves the line alone.
for (const mark of [undefined, 'wholesale']) {
  const reviewed = { ...inBasket, ...(mark ? { display_price_mode: mark } : {}), pricing_product: { id: 7, selling_price_usd: 10, wholesale_price_usd: 0 } }
  const once = repricePromotionCartLines([reviewed], [], 4100, 1).cart, ruled = applyWholesaleAutoPricing(once, { enabled: true, minQuantity: 1 }, 4100, {}, 1), again = repricePromotionCartLines(ruled.cart, [], 4100, 1)
  const line = again.cart[0] as Record<string, unknown>
  assert.deepEqual([Number(line.wholesale_price_usd || 0) > 0, line.display_price_mode ?? line.price_mode, line.price_mode, line.total_usd], [false, 'selling', 'selling', 20], `marked ${mark ?? 'by its price'}`)
  assert.deepEqual([ruled.changed, again.changed], [false, false], 'the basket is still')
}
// A line that the rule for larger amounts had put at the wholesale price falls to the price that runs today as well, whichever of the two looks at the basket next.
{
  const rule = { enabled: true, minQuantity: 10 }
  let cart: any[] = applyWholesaleAutoPricing([{ ...inBasket, quantity: 12, price_mode: 'selling', applied_price_usd: 10 }], rule, 4100, {}, 1).cart
  assert.deepEqual([cart[0].price_mode, cart[0].wholesale_auto], ['wholesale', true])
  cart = cart.map((line) => ({ ...line, pricing_product: onOffer.pricing_product }))
  for (let drawing = 0; drawing < 4; drawing += 1) { cart = repricePromotionCartLines(cart, [], 4100, 1).cart; cart = applyWholesaleAutoPricing(cart, rule, 4100, {}, 1).cart }
  assert.deepEqual([cart[0].price_mode, quoteSaleCartLines(cart, [], 4100).get('a')!.total_usd], ['promotion', 96], 'the promotion of today, not the full price')
}
// Free goods stay sellable: a retail price of 0, a promotion of all of the price, a discount of all of it by hand.
for (const [name, free] of Object.entries({
  'retail 0': { ...inBasket, price_mode: 'selling', pricing_product: { id: 7, selling_price_usd: 0, wholesale_price_usd: 0 } },
  'promotion 100%': { ...onOffer, price_mode: 'promotion', pricing_product: { ...onOffer.pricing_product, discount_percent: 100 } },
  'by hand 100%': { ...inBasket, price_mode: 'selling', manual_discount_type: 'percent', manual_discount_value: 100, pricing_product: { id: 7, selling_price_usd: 10, wholesale_price_usd: 0 } },
})) assert.equal(quoteSaleCartLines([free as typeof inBasket], [], 4100).get('a')!.total_usd, 0, name)
console.log('PASS a riel-only wholesale price never sells a line at $0')
