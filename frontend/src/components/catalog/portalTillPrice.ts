import { roundMoney2, sellingPriceCeilCent } from '../../utils/moneyPrecision.ts'
import { capturePricingProduct, capturePricingRule, evaluateCapturedPricingPool } from '../../utils/saleItemPricing.ts'
import { ruleAppliesToProduct, type PromotionRule } from '../../utils/promotionRules.ts'

/**
 * The dollar price of one piece as the till charges it: the till's own sale quote for a basket of one, so a saving or
 * threshold written only in riel counts as it does at the counter. Not the till module itself: the storefront does not load it.
 */
export function tillPieceUsd(product: Record<string, unknown>, rules: readonly PromotionRule[] = [], exchangeRate: unknown = 0): number {
  const selling = sellingPriceCeilCent(Number(product.selling_price_usd) || 0)
  if (!(selling > 0)) return 0
  // An editor draft has no id yet. Only this product's rules travel, so a long product list cannot refuse the quote.
  const id = Number(product.id) > 0 ? Number(product.id) : 1
  const own = rules.filter((rule) => ruleAppliesToProduct(rule, product))
  // Nothing can lower the price: no quote to build (a page draws many cards).
  if (!own.length && !Number(product.discount_enabled)) return selling
  const captured = own.map((rule) => capturePricingRule({ ...rule, product_ids: rule.scope_type === 'products' ? [id] : [] }))
  try {
    const amounts = evaluateCapturedPricingPool({ version: 1, pool_key: 'website', evaluation_time: new Date().toISOString(), exchange_rate: Number(exchangeRate) || 4100, rules: captured,
      lines: [{ line_key: 'piece', source: 'promotion', product: capturePricingProduct({ ...product, id, selling_price_usd: selling, wholesale_price_usd: null }), selling_price_input_usd: null, manual: { type: 'none', value: 0 } }] },
    { piece: 1 })
    return roundMoney2(amounts.get('piece')!.total_usd)
  } catch {
    // Data the till's quote refuses cannot be sold at a saving either: the plain price.
    return selling
  }
}
