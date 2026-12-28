import { calculateProductDiscount, isProductDiscountActive, normalizePriceValue } from '../../utils/pricing.ts'
import { rielForUsd } from '../../utils/rielCash.ts'
import { tillPieceUsd } from './portalTillPrice.ts'
import { promotionBadgeForProduct, evaluatePromotionPricing, isProductPromoted, type PromotionRule } from '../../utils/promotionRules.ts'

type PortalProduct = Record<string, unknown>

interface PortalDisplayConfig {
  priceDisplay?: string
  exchangeRate?: unknown
  highlightRankLimit?: unknown
  showRecommendedBadge?: boolean
  showPromotionBadge?: boolean
  showTopSellerBadge?: boolean
  showTopProductBadge?: boolean
  showNewArrivalBadge?: boolean
}

interface PortalPromotionDetails {
  active: boolean
  percentOff: number
  label: string
  badgeColor: string
  discountAmountUsd: number
  discountAmountKhr: number
  // G1: a "buy >= X save Y" rule advertises without cutting the qty-1
  // price -- the card shows the deal text instead of a slashed price.
  isQuantityHint: boolean
  minQuantity: number
}

type PortalCopy = (key: string, fallback: string) => string
type PortalPriceFormatter = (usd: unknown, khr: unknown, config: PortalDisplayConfig) => string

/**
 * Every price the public shop shows. The dollar price rounds up to the cent, as the till charges it; the riel is that
 * price at today's rate in cash notes (utils/rielCash.ts). The saved riel price is not read, the till ignores it, unless
 * there is no dollar price at all: that product is priced in riel, shown as it is (as shownPrice does, utils/pricing.ts).
 */
export function formatPortalPrice(usd: unknown, savedKhr: unknown, config: PortalDisplayConfig): string {
  const usdValue = normalizePriceValue(usd || 0)
  if (!(usdValue > 0) && Number(savedKhr) > 0) return `${normalizePriceValue(savedKhr).toLocaleString('en-US')}៛`
  const usdText = `$${usdValue.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  const display = String(config.priceDisplay || '').toUpperCase()
  if (display !== 'KHR' && display !== 'BOTH') return usdText
  const khrText = `${rielForUsd(usdValue, Number(config.exchangeRate) || 4100).toLocaleString('en-US')}៛`
  return display === 'KHR' ? khrText : `${usdText} / ${khrText}`
}

/**
 * The price on a My List or Saved row, and in its share text. The stored text is as old as the day it was saved, so it
 * is written again: from the loaded product, else from the stored dollar price (or the dollars in an older text).
 */
export function portalListPriceText(
  row: { priceText?: string; priceUsd?: number },
  loadedText: string | undefined,
  config: PortalDisplayConfig & { showPrices?: boolean },
): string {
  if (!config.showPrices) return ''
  if (loadedText !== undefined) return loadedText
  // A product priced in riel only has no dollar price to work from: its stored riel stands.
  if (row.priceUsd === 0 && !String(row.priceText).includes('$')) return String(row.priceText || '')
  const written = /\$([\d,]+(?:\.\d+)?)/.exec(row.priceText || '')
  const usd = row.priceUsd ?? (written ? Number(written[1].replace(/,/g, '')) : undefined)
  return usd === undefined ? '' : formatPortalPrice(usd, undefined, config)
}

// This used to be a second, independent copy of the same discount math
// as utils/pricing.ts (the one POS.tsx and ProductForm.tsx use) -- same
// discount_enabled/type/percent/amount/starts_at/ends_at rules, but with
// its own normalizePriceValue() that rounded with plain Math.round instead
// of utils/pricing.ts's roundUpToDecimals(). The two could disagree by a
// cent on the same product/discount at the exact same moment: POS (and
// the admin product editor preview) would show one discounted price,
// the public customer portal a different one, purely from which file's
// copy of "round the price" ran. Delegating to the shared implementation
// here instead of maintaining a second one that can silently drift.
function calculatePortalDiscount(product: PortalProduct = {}, exchangeRate = 4100) {
  return calculateProductDiscount(product, exchangeRate)
}

export function normalizeRecommendedProductIds(value: unknown): number[] {
  const source = Array.isArray(value)
    ? value
    : (() => {
        try {
          return JSON.parse(String(value || '[]'))
        } catch {
          return []
        }
      })()

  if (!Array.isArray(source)) return []
  const seen = new Set<number>()
  const ids: number[] = []
  source.forEach((entry) => {
    const id = Number(entry)
    if (!Number.isFinite(id) || id <= 0 || seen.has(id)) return
    seen.add(id)
    ids.push(id)
  })
  return ids
}

// showStockStatus is opt-out (undefined/anything but literal `false` means
// "show"), matching the two JSX call sites in CatalogProductsSection.tsx
// (filter-pill row + card StatusPill badge). Extracted so that toggle has a
// pure, directly-testable single source of truth instead of two inline
// `!== false` checks that could silently drift apart.
export function shouldShowStockStatus(config: { showStockStatus?: boolean } = {}): boolean {
  return config.showStockStatus !== false
}

export type PortalStockStatus = 'in_stock' | 'low_stock' | 'out_of_stock'

// Higher = more available. Used when several server rows merge into one
// storefront card: the combined badge takes the MOST available status, so
// a product that any branch/row still carries never shows as out of stock.
const PORTAL_STOCK_STATUS_RANK: Record<PortalStockStatus, number> = {
  out_of_stock: 0,
  low_stock: 1,
  in_stock: 2,
}

// With the merchant's stock-status switch off the Worker publishes no stock
// data at all (no status, no quantity) and has already applied every stock
// rule to the list, so the browser has nothing to judge and must not hide or
// badge the product as out of stock.
function portalStockWithheld(product: PortalProduct): boolean {
  return product?.stock_status == null && product?.branch_availability == null
    && product?.stock_quantity == null && product?.branch_stock == null
}

function normalizePortalStockStatus(value: unknown): PortalStockStatus | null {
  return value === 'in_stock' || value === 'low_stock' || value === 'out_of_stock' ? value : null
}

export function combinePortalStockStatus(a: unknown, b: unknown): PortalStockStatus {
  const left = normalizePortalStockStatus(a) || 'out_of_stock'
  const right = normalizePortalStockStatus(b) || 'out_of_stock'
  return PORTAL_STOCK_STATUS_RANK[right] > PORTAL_STOCK_STATUS_RANK[left] ? right : left
}

// SECURITY BOUNDARY (public storefront): the portal API never ships raw
// stock_quantity / per-branch quantities / low- and out-of-stock thresholds
// to shoppers. Every public product payload (/bootstrap, /catalog/products,
// search) carries a server-computed `stock_status` plus per-branch
// `branch_availability` statuses (routes/portal.ts withLivePortalStock), with
// the website's own levels (owner decision of 16 Nov 2026) already applied
// there. This resolver only reads that answer and holds no threshold math, so
// it cannot drift from the server's rule: a row with no served status shows no
// stock label (in_stock), never a guess from a fixed 10.
export function resolvePortalStockStatus(
  product: PortalProduct = {},
  branchId: unknown = 'all',
): PortalStockStatus {
  if (portalStockWithheld(product)) return 'in_stock'
  const wholeStore = !branchId || branchId === 'all'
  if (wholeStore) return normalizePortalStockStatus(product?.stock_status) ?? 'in_stock'
  const availability = Array.isArray(product?.branch_availability) ? product.branch_availability : []
  const entry = availability.find((row) => String((row as PortalProduct | null | undefined)?.branch_id) === String(branchId))
  const served = entry ? normalizePortalStockStatus((entry as PortalProduct).status) : null
  if (served) return served
  // Server-shaped payload but no entry for this branch: no stock row there at all.
  return normalizePortalStockStatus(product?.stock_status) ? 'out_of_stock' : 'in_stock'
}

export type ColumnRange = readonly [min: number, max: number]

export const PORTAL_GRID_LIMITS = {
  desktop: [2, 8],
  phone: [2, 3],
} as const satisfies Record<'desktop' | 'phone', ColumnRange>

export function clampToRange(value: number, [min, max]: ColumnRange): number {
  return value < min ? min : value > max ? max : value
}

// Indexed by column count (0 and 1 are below the limits); each class stays written out for Tailwind.
const DESKTOP_GRID_CLASSES = [
  '',
  '',
  'lg:grid-cols-2',
  'lg:grid-cols-2 xl:grid-cols-3',
  'lg:grid-cols-2 xl:grid-cols-4',
  'lg:grid-cols-3 xl:grid-cols-5',
  'lg:grid-cols-3 xl:grid-cols-6',
  'lg:grid-cols-4 xl:grid-cols-7',
  'lg:grid-cols-4 xl:grid-cols-8',
] as const

export function getPortalGridClass(desktopColumns: unknown): string {
  return DESKTOP_GRID_CLASSES[clampToRange(Math.round(Number(desktopColumns || 4)), PORTAL_GRID_LIMITS.desktop)]
    ?? DESKTOP_GRID_CLASSES[PORTAL_GRID_LIMITS.desktop[1]]
}

export function getPortalMobileGridClass(mobileColumns: unknown): string {
  const normalized = clampToRange(Math.round(Number(mobileColumns || 2)), PORTAL_GRID_LIMITS.phone)
  // Always at least 2 columns on phones (matches the reference storefront layout),
  // and step up at the `sm:` (tablet) breakpoint.
  if (normalized === 3) return 'grid-cols-2 sm:grid-cols-3'
  return 'grid-cols-2 sm:grid-cols-2'
}

// Owner, 2 Nov 2026: the product grid follows the screen: 2 on phones, 3 on tablets, then 4, 5 and 6 as it gets
// wider. Written out for Tailwind. Automatic is the default (an unset setting is automatic); a shop that turned
// "Automatic columns" off in the Website Editor keeps the fixed counts it chose (getPortalMobileGridClass/getPortalGridClass).
export const PORTAL_AUTO_GRID_CLASS = 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6'

export function getPortalProductGridClass(config: { gridColumnsAuto?: unknown; gridColumnsMobile?: unknown; gridColumnsDesktop?: unknown }): string {
  if (config.gridColumnsAuto !== false) return PORTAL_AUTO_GRID_CLASS
  return `${getPortalMobileGridClass(config.gridColumnsMobile)} ${getPortalGridClass(config.gridColumnsDesktop)}`
}

export function productMatchesPortalBranches(product: PortalProduct = {}, branchFilter: unknown): boolean {
  if (!Array.isArray(branchFilter) || !branchFilter.length || portalStockWithheld(product)) return true
  // Server-shaped rows carry redacted per-branch statuses; a branch matches
  // when the product isn't out of stock there. Legacy rows (editor preview
  // drafts, pre-deploy caches) keep the old entry-existence check.
  const availability = Array.isArray(product?.branch_availability) ? product.branch_availability : []
  if (availability.length) {
    return branchFilter.some((branchId) => availability.some((entry) => (
      String((entry as PortalProduct | null | undefined)?.branch_id) === String(branchId)
      && (entry as PortalProduct | null | undefined)?.status !== 'out_of_stock'
    )))
  }
  const branchStock = Array.isArray(product?.branch_stock) ? product.branch_stock : []
  return branchFilter.some((branchId) => (
    branchStock.some((entry) => String((entry as PortalProduct | null | undefined)?.branch_id) === String(branchId))
  ))
}

// G1: with rules present this delegates to the shared promotion kernel
// (utils/promotionRules.ts -- the same one POS charges with), so the
// storefront can never advertise a price POS wouldn't charge. With no
// rules (older callers, admin preview) it stays the plain per-product
// discount read it always was.
export function getPortalPromotionDetails(product: PortalProduct = {}, promotionRules: readonly PromotionRule[] = [], exchangeRate: unknown = 0): PortalPromotionDetails {
  if (promotionRules.length) {
    const badge = promotionBadgeForProduct(product, promotionRules)
    const evaluation = evaluatePromotionPricing(product, 1, promotionRules, Number(exchangeRate) || 4100)
    return {
      active: badge.active,
      percentOff: Math.max(0, badge.percent_off || 0),
      label: (badge.show_title && badge.title) || String(product?.discount_label || ''),
      badgeColor: badge.active ? badge.badge_color : String(product?.discount_badge_color || '#e11d48'),
      discountAmountUsd: evaluation.line_discount_usd || 0,
      discountAmountKhr: evaluation.line_discount_khr || 0,
      isQuantityHint: badge.kind === 'quantity_hint',
      minQuantity: badge.min_quantity || 0,
    }
  }
  const promotion = calculatePortalDiscount(product)
  const active = promotion.active
  return {
    active,
    percentOff: Math.max(0, promotion.percent_off || 0),
    label: String(product?.discount_label || ''),
    badgeColor: String(product?.discount_badge_color || '#e11d48'),
    discountAmountUsd: promotion.discount_amount_usd || 0,
    discountAmountKhr: promotion.discount_amount_khr || 0,
    isQuantityHint: false,
    minQuantity: 0,
  }
}

export function buildPortalPricePresentation(
  product: PortalProduct = {},
  config: PortalDisplayConfig = {},
  formatPortalPrice: PortalPriceFormatter,
  promotionRules: readonly PromotionRule[] = [],
) {
  const promotion = getPortalPromotionDetails(product, promotionRules, config.exchangeRate)
  const evaluation = promotionRules.length ? evaluatePromotionPricing(product, 1, promotionRules, Number(config.exchangeRate) || 4100) : null
  const discounted = evaluation
    ? { applied_price_usd: evaluation.unit_price_usd, applied_price_khr: evaluation.unit_price_khr }
    : calculatePortalDiscount(product)
  // A quantity hint doesn't cut the qty-1 price -- show the normal price
  // (no strikethrough) and let the badge carry the deal.
  const priceCut = promotion.active && !promotion.isQuantityHint
  // The dollar price is the till's for one piece; the riel beside it is worked out from it.
  const activeUsd = tillPieceUsd(product, promotionRules, config.exchangeRate)
  const normalUsd = normalizePriceValue(product?.selling_price_usd || 0)
  // With a dollar price only a lower price is crossed out; the rule reading above may see a riel saving that moved nothing.
  const cut = normalUsd > 0 ? activeUsd < normalUsd : priceCut
  const activeKhr = Math.round(priceCut ? discounted.applied_price_khr : Number(product?.selling_price_khr || 0))
  // A product the server sent without any price (the store hides prices; an editor draft can still switch them
  // on) has nothing to show: blank, not "$0.00".
  const priced = product?.selling_price_usd !== undefined || product?.selling_price_khr !== undefined
  return {
    // The saved riel travels only for a product with no dollar price: a saving that takes the whole price shows zero.
    primaryText: priced ? formatPortalPrice(activeUsd, Number(product?.selling_price_usd) > 0 ? undefined : activeKhr, config) : '',
    priceUsd: priced ? Number(activeUsd) || 0 : undefined,
    originalText: cut && priced
      ? formatPortalPrice(product?.selling_price_usd, product?.selling_price_khr, config)
      : '',
    promotion,
  }
}

export function buildPortalHighlightBadges(
  product: PortalProduct = {},
  config: PortalDisplayConfig = {},
  copy: PortalCopy,
  promotionRules: readonly PromotionRule[] = [],
) {
  const badges: Array<Record<string, unknown>> = []
  const rankLimit = Math.max(1, Math.min(10, Number(config?.highlightRankLimit || 3)))
  const promotion = getPortalPromotionDetails(product, promotionRules)
  const topSellerRank = Number(product?.top_seller_rank || 0)
  const topProductRank = Number(product?.top_product_rank || 0)

  if (config?.showRecommendedBadge && product?.portal_recommended) {
    badges.push({
      key: 'recommended',
      tone: 'emerald',
      label: copy('recommendedBadge', 'Recommended'),
    })
  }

  if (config?.showPromotionBadge && promotion.active) {
    badges.push({
      key: 'promotion',
      tone: 'rose',
      color: promotion.badgeColor,
      label: promotion.isQuantityHint
        ? (promotion.label || copy('promotionBadgeBuy', 'Buy') + ' ' + promotion.minQuantity + '+')
        : promotion.label
          ? promotion.label
          : promotion.percentOff >= 5
            ? replaceRankVars(copy('promotionBadgePercent', '-{value}%'), promotion.percentOff)
            : copy('promotionBadge', 'Promo'),
    })
  }

  if (config?.showTopSellerBadge && topSellerRank > 0 && topSellerRank <= rankLimit) {
    badges.push({
      key: 'top-seller',
      tone: 'amber',
      rank: topSellerRank,
      label: normalizeRankBadgeLabel(copy('topSellerBadge', 'Top Seller')),
    })
  }

  if (
    config?.showTopProductBadge
    && topProductRank > 0
    && topProductRank <= rankLimit
    && !(config?.showTopSellerBadge && topSellerRank > 0 && topSellerRank <= rankLimit)
  ) {
    badges.push({
      key: 'top-product',
      tone: 'blue',
      rank: topProductRank,
      label: normalizeRankBadgeLabel(copy('topProductBadge', 'Top Product')),
    })
  }

  if (config?.showNewArrivalBadge && Number(product?.new_arrival_rank || 0) > 0 && Number(product.new_arrival_rank) <= rankLimit) {
    badges.push({
      key: 'new-arrival',
      tone: 'violet',
      label: copy('newArrivalBadge', 'New'),
    })
  }

  return badges.slice(0, 2)
}

function replaceRankVars(template: unknown, value: unknown): string {
  return String(template || '').replace(/\{value\}/g, String(value))
}

function normalizeRankBadgeLabel(template: unknown): string {
  return String(template || '')
    .replace(/\{value\}/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

// G1 ordering rule for the portal grid: promoted products occupy the block
// above the alphabetical run (the A-Z rail indexes what comes after).
// Stable within both blocks; delegates the "is promoted" question to the
// shared kernel.
export function partitionPortalPromotedFirst<T extends PortalProduct>(
  products: readonly T[] = [],
  promotionRules: readonly PromotionRule[] = [],
): { promoted: T[]; rest: T[] } {
  const promoted: T[] = []
  const rest: T[] = []
  for (const product of products) {
    const hit = promotionRules.length ? isProductPromoted(product, promotionRules) : isProductDiscountActive(product)
    ;(hit ? promoted : rest).push(product)
  }
  return { promoted, rest }
}
