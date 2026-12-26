import ProductNameRail from '../shared/ProductNameRail'
import { priceText } from '../../utils/pricing.ts'
/**
 * ONE product card. The POS grid's card, lifted out of POS.tsx so the other
 * surface that searches products for a SALE -- the sale detail modal's
 * "Add items to this sale" and its Replace picker -- shows the identical
 * thing instead of a one-line row of its own.
 *
 * Owner, 2026-09-06: "for add to item, the design when clicked should be like
 * the POS, same identical design, don't create new." The click half became the
 * POS's own detail sheet first; this is the half you look at BEFORE clicking.
 * The POS renders this component -- it is not a copy taken from it -- so the
 * two surfaces cannot drift apart again.
 *
 * Everything environment-specific arrives as a prop, because "the stock on
 * this card" means a different shelf on each surface: the POS reads its
 * branch filter / best branch, the sale screen reads the sale's own branch.
 * The card never decides that; it only renders what `getStock` answers.
 *
 * P4-4b: memoized (default-exported wrapped in `memo`). The POS grid renders
 * 20-50+ of these per page and re-renders on every cart edit / cash-drawer
 * keystroke unrelated to the catalogue; without memo every card re-ran its
 * price/promotion/expiry math each time. Memo only pays off because every
 * caller now hands it referentially stable props for an unchanged product
 * (POS.tsx caches `onOpen`/`onOpenImage` per product id and hoists
 * `getStock`; `getVariantChoices` no longer returns a fresh `[]` per call --
 * see posCore.ts). Do not add an inline arrow-function prop at a call site
 * without checking it stays stable across renders, or this memo goes back to
 * comparing different functions every time and buys nothing.
 */
import { memo } from 'react'
import ImageOff from 'lucide-react/dist/esm/icons/image-off.js'
import ProductImage from './ProductImage'
import { computeExpiryStatus } from './posCore.ts'
import { getProductGalleryImages } from '../products/helpers/productGalleryHelpers.ts'
import { getKhmerTextProps } from '../../utils/scriptTypography.ts'
import { effectiveLowStockThreshold, type LowStockConfig } from '../../utils/lowStockSettings.ts'
import { promotionBadgeForProduct, evaluatePromotionPricing, type PromotionRule } from '../../utils/promotionRules.ts'

/**
 * Deliberately structural and open: the POS holds a full catalogue row and
 * the sale screen holds a search result, and neither has to pretend to be the
 * other for a card that only reads names, prices and thresholds off it.
 */
export type ProductCardProduct = Record<string, unknown>

/**
 * The group summary the card prints on its bottom row. The POS reads it off
 * the row (`__groupMeta`, built by the catalogue grouping); the sale screen
 * builds it from its own search groups. Same three numbers either way.
 */
export type ProductCardGroupMeta = {
  groupKind?: string
  maxSellingPriceUsd?: number
  stockTotal?: number
}

export interface ProductCardProps {
  /** Compact USD-only presentation for the POS catalog. */
  posPresentation?: boolean
  product: ProductCardProduct
  /** The group's sellable rows -- empty for a flat product. */
  variants: readonly ProductCardProduct[]
  groupMeta: ProductCardGroupMeta | null
  /** Units on the shelf THIS surface is reading. */
  getStock: (product: ProductCardProduct) => number
  lowStockConfig: LowStockConfig
  promotionRules: readonly PromotionRule[]
  exchangeRate: number
  fmtUSD: (value: number) => string
  fmtKHR: (value: number) => string
  t: (key: string) => string
  /** The POS's `posCopy`: an en/km pair for text that is not a pack key. */
  copy: (en: string, km?: string) => string
  onOpen: (options: { groupProduct: boolean; inStock: boolean }) => void
  /**
   * Opens the image lightbox. Optional: a surface with no lightbox omits it
   * and the thumbnail is plain decoration rather than a control that does
   * nothing -- tapping it still opens the product, because the card does.
   */
  onOpenImage?: () => void
  /**
   * This card holds the one child row whose barcode is exactly what was
   * scanned or typed: outline it and mark it so the grid can scroll to it.
   * Nothing is picked -- the person still taps the card (or presses Enter).
   * An outline, not a ring: `.dark .card` forces its own box-shadow.
   */
  scanHit?: boolean
}

function asNumber(value: unknown): number {
  return Number(value || 0)
}

const CARD_IMAGE_FRAME = 'relative w-full aspect-square rounded-lg bg-gray-100 dark:bg-gray-700 flex items-center justify-center mb-2 overflow-hidden'

function promotionText(product: ProductCardProduct, promotionRules: readonly PromotionRule[], exchangeRate: number, fmtUSD: (value: number) => string, label: string): string {
  const badge = promotionBadgeForProduct(product, promotionRules)
  return badge.kind === 'quantity_hint'
    ? ((badge.show_title && badge.title) || `${label} ${badge.min_quantity}+`)
    : `${(badge.show_title && badge.title) || String(product.discount_label || '') || label} ${priceText(fmtUSD, evaluatePromotionPricing(product, 1, promotionRules, exchangeRate).unit_price_usd || 0)}`
}

function ProductDiscountBadge({
  product,
  exchangeRate,
  fmtUSD,
  label = 'Discounts',
  promotionRules = [],
}: {
  exchangeRate: number
  fmtUSD: (value: number) => string
  label?: string
  product: ProductCardProduct
  promotionRules?: readonly PromotionRule[]
}) {
  // G1: one kernel decides what the card advertises -- the product's own
  // discount OR the best promotion rule, including "buy >= X" deals that
  // don't cut the qty-1 price but must still be visible on the card.
  const badge = promotionBadgeForProduct(product, promotionRules)
  if (!badge.active) return null
  const text = badge.kind === 'quantity_hint'
    ? ((badge.show_title && badge.title) || `${label} ${badge.min_quantity}+`)
    : `${(badge.show_title && badge.title) || String(product?.discount_label || '') || label} ${priceText(fmtUSD, evaluatePromotionPricing(product, 1, promotionRules, exchangeRate).unit_price_usd || 0)}`
  return (
    <span className="absolute bottom-1 left-1 right-1 z-10 truncate rounded-md px-1.5 py-0.5 text-center text-[10px] font-bold text-white shadow-sm" style={{ backgroundColor: badge.badge_color || '#e11d48' }} title={text} data-reveal-text={text}>
      {text}
    </span>
  )
}

function ProductCardComponent({
  posPresentation = false,
  product,
  variants,
  groupMeta,
  getStock,
  lowStockConfig,
  promotionRules,
  exchangeRate,
  fmtUSD,
  fmtKHR,
  t,
  copy,
  onOpen,
  onOpenImage,
  scanHit = false,
}: ProductCardProps) {
  const displayName = String(product.__displayName || product.name || '')
  const unit = String(product.unit || '')
  const tagLabel = String(product.tag_label || '').trim()
  const primaryImage = getProductGalleryImages(product)[0] || ''
  const groupProduct = variants.length > 0
  const choiceLabel = groupMeta?.groupKind === 'variant'
    ? copy('Variants', 'ជម្រើសផ្សេងៗ')
    : copy('Options', 'ជម្រើស')
  const stock   = getStock(product)
  const variantInStock = variants.some((variant) => getStock(variant) > asNumber(variant.out_of_stock_threshold))
  const inStock = groupProduct ? variantInStock : stock > asNumber(product.out_of_stock_threshold)
  const promoBadge = promotionBadgeForProduct(product, promotionRules)
  const compactPromotionTitle = posPresentation && promoBadge.active
    ? promotionText(product, promotionRules, exchangeRate, fmtUSD, copy('Discounts', 'ការបញ្ចុះតម្លៃ'))
    : ''
  const expiryInfo = !groupProduct ? computeExpiryStatus(product.expiry_date as string | null | undefined, product.expiry_alert_days) : null
  const imageContent = (
    <>
      {primaryImage ? <ProductImage src={primaryImage} alt={displayName} className="w-full h-full object-cover" /> : <ImageOff className="h-5 w-5 text-gray-400" />}
      {!posPresentation ? <ProductDiscountBadge product={product} exchangeRate={exchangeRate} fmtUSD={fmtUSD} label={copy('Discounts', 'ការបញ្ចុះតម្លៃ')} promotionRules={promotionRules} /> : null}
    </>
  )
  const stockTone = !inStock ? 'text-red-500' : stock <= effectiveLowStockThreshold(lowStockConfig, product.low_stock_threshold) ? 'text-yellow-500' : 'text-emerald-500'
  // The till's default card prints a flat product's quantity at the right end of its price row (owner A230).
  const quantityBesidePrice = posPresentation && !groupProduct
  return (
    <div
      role="button"
      tabIndex={0}
      data-scan-hit={scanHit ? 'true' : undefined}
      className={`card relative min-w-0 cursor-pointer ${posPresentation ? 'p-2 sm:p-2.5' : 'p-3'} text-left transition-all ${inStock ? 'hover:shadow-md hover:border-blue-300 dark:hover:border-blue-600' : 'opacity-60'}${scanHit ? ' outline outline-2 outline-primary-500' : ''}`}
      onClick={() => onOpen({ groupProduct, inStock })}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen({ groupProduct, inStock })
        }
      }}
    >
      {onOpenImage ? (
        <button
          type="button"
          className={CARD_IMAGE_FRAME}
          onClick={(event) => { event.stopPropagation(); onOpenImage() }}
          aria-label={copy('Preview product images', 'មើលរូបភាពទំនិញ')}
          title={copy('Preview product images', 'មើលរូបភាពទំនិញ')}
        >
          {imageContent}
        </button>
      ) : (
        <div className={CARD_IMAGE_FRAME}>{imageContent}</div>
      )}
      {/* The purple "Groups: N" chip that used to sit here was
          removed (user): it duplicated the "Options: N" count now
          shown on the bottom row below — same number twice. */}
      <p {...getKhmerTextProps(displayName, 'text-xs font-medium text-gray-900 dark:text-white leading-tight mb-1')}>
        <ProductNameRail name={displayName} />
        {/* P4: the operator's own memory-aid tag chip */}
        {tagLabel ? (
          <span className="ml-1 inline-flex items-center rounded-full bg-sky-100 px-1.5 py-0.5 align-middle text-[9px] font-semibold text-sky-700 dark:bg-sky-900/30 dark:text-sky-300">{tagLabel}</span>
        ) : null}
      </p>
      {/* Product cards show only the normal selling price. VIP
          stays inside the product's price options, matching the
          wholesale tier instead of advertising a tier label on
          the outside grid. Grouped cards still show the highest
          option selling price. */}
      <div data-card-price-row className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="text-sm font-bold text-blue-600">
          {priceText(fmtUSD, groupProduct ? (groupMeta?.maxSellingPriceUsd || asNumber(product.selling_price_usd)) : asNumber(product.selling_price_usd))}
        </span>
        {quantityBesidePrice ? <p {...getKhmerTextProps(unit, `detail-scroll-text ml-auto min-w-0 max-w-full text-[11px] font-medium ${stockTone}`)} title={`${stock} ${unit}`}>{`${stock} ${unit}`}</p> : null}
      </div>
      {!posPresentation && asNumber(product.selling_price_khr) > 0 && !groupProduct ? <p className="text-xs text-gray-400">{priceText(fmtKHR, asNumber(product.selling_price_khr))}</p> : null}
      {!posPresentation && promoBadge.active ? (
        <p className="text-[11px] font-semibold" style={{ color: promoBadge.badge_color || '#e11d48' }}>
          {promoBadge.kind === 'quantity_hint'
            ? ((promoBadge.show_title && promoBadge.title) || `${copy('Buy', 'ទិញ')} ${promoBadge.min_quantity}+`)
            : `${(promoBadge.show_title && promoBadge.title) || String(product.discount_label || '') || copy('Discounts', 'ការបញ្ចុះតម្លៃ')} ${priceText(fmtUSD, evaluatePromotionPricing(product, 1, promotionRules, exchangeRate).unit_price_usd)}`}
        </p>
      ) : null}
      {/* Colored qty+unit instead of a separate "Out of Stock" label --
          same convention as Products/Inventory/Branches: red when out,
          amber/yellow when low, emerald when healthy. Group products have
          no single qty to color against (variants can each differ), so
          they keep the neutral gray style. */}
      {/* Grouped card's bottom row (user): "Options: N | Total: n"
          — the single home for the option count (the removed
          purple chip's duplicate) and the summed stock. The
          labels stay grey but the NUMBERS carry colour (user,
          Sep 3 2026): the option count in the accent, the summed
          stock in the same red/amber/emerald convention a flat
          product's "qty unit" uses, judged against the group's
          total. A flat product keeps its coloured "qty unit". */}
      {quantityBesidePrice && !promoBadge.active ? null : <div className="mt-0.5 flex min-w-0 items-center gap-1">
      {quantityBesidePrice ? <span className="flex-1" /> : <p {...getKhmerTextProps(groupProduct ? choiceLabel : unit, `min-w-0 flex-1 ${posPresentation ? 'detail-scroll-text text-[11px]' : 'text-xs'} font-medium ${groupProduct ? 'text-gray-400 font-normal' : stockTone}`)} title={groupProduct ? `${choiceLabel}: ${variants.length}${groupMeta?.stockTotal != null ? ` | ${copy('Total', 'សរុប')}: ${groupMeta.stockTotal}` : ''}` : `${stock} ${unit}`}>
        {groupProduct ? (
          <>
            {choiceLabel}: <span className="font-semibold text-primary-600 dark:text-primary-400">{variants.length}</span>
            {groupMeta?.stockTotal != null ? (
              <>
                {' | '}{copy('Total', 'សរុប')}: <span className={`font-semibold ${groupMeta.stockTotal <= 0 ? 'text-red-500' : groupMeta.stockTotal <= effectiveLowStockThreshold(lowStockConfig, product.low_stock_threshold) ? 'text-yellow-500' : 'text-emerald-500'}`}>{groupMeta.stockTotal}</span>
              </>
            ) : null}
          </>
        ) : `${stock} ${unit}`}
      </p>}
      {posPresentation && promoBadge.active ? (
        <span className="max-w-[45%] shrink-0 truncate rounded px-1.5 py-0.5 text-[10px] font-bold text-white" style={{ backgroundColor: promoBadge.badge_color || '#e11d48' }} title={compactPromotionTitle} aria-label={compactPromotionTitle} data-reveal-text={compactPromotionTitle}>
          {copy('Deal', 'ប្រូម៉ូសិន')}
        </span>
      ) : null}
      </div>}
      {expiryInfo && expiryInfo.status !== 'ok' ? (
        <p className={`text-[11px] font-semibold ${expiryInfo.status === 'expired' ? 'text-red-600' : 'text-yellow-600'}`}>
          {expiryInfo.status === 'expired' ? (t('expired') || 'Expired') : (t('expiring_soon') || 'Expiring soon')}
        </p>
      ) : null}
    </div>
  )
}

const ProductCard = memo(ProductCardComponent)
export default ProductCard
