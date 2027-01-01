import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import BadgePercent from 'lucide-react/dist/esm/icons/badge-percent.js'
import {
  PORTAL_LIGHT_SURFACE,
  PORTAL_MERCHANT_COLOR_DEFAULTS,
  ensureAccessibleSurface,
  readableInkOn,
} from './portalContrast.ts'
import { portalScrollBehavior } from './portalMotion.ts'
import { resolveProductNames } from './productDetailSections.ts'
import {
  evaluatePromotionPricing,
  isProductPromoted,
  promotionAutoLabel,
  type PromotionRule,
} from '../../utils/promotionRules.ts'
import { tillPieceUsd } from './portalTillPrice.ts'
import { normalizePriceValue } from '../../utils/pricing.ts'

// G3 (Part 399): "one auto-scrolling row above search; '·' dots represent
// each promoted product/promotion, click a dot to jump. Promos render
// Title + discount." One horizontal strip that drifts on its own,
// pauses while the visitor is over/touching it, and offers a dot per
// item; clicking a dot scrolls that item into view. Deliberately
// dependency-free -- a scroll container plus requestAnimationFrame.

type PortalProduct = Record<string, unknown> & { id: number | string; name?: string }

type StripItem =
  | { kind: 'rule'; key: string; ruleId: number; label: string; color: string }
  | { kind: 'product'; key: string; product: PortalProduct; label: string; priceText: string; color: string }

const MAX_PRODUCT_ITEMS = 12
// Brass (amber-800) when a rule carries no colour of its own.
const PROMO_FALLBACK_COLOR = '#92400e'
const DRIFT_PX_PER_FRAME = 0.4

export default function PortalPromoStrip({
  products = [],
  promotionRules = [],
  copy,
  formatPrice,
  showPrices,
  exchangeRate,
  openProductDetail,
  promoFacet = '',
  setPromoFacet,
}: {
  products?: PortalProduct[]
  promotionRules?: PromotionRule[]
  copy: (key: string, fallback?: string) => string
  formatPrice: (usd: unknown, khr: unknown) => string
  showPrices: boolean
  exchangeRate?: unknown
  openProductDetail?: (product: PortalProduct) => void
  // The campaign chip narrows the grid to that rule's products (search
  // param promo=rule:<id>); tapping the pressed chip clears it. Optional so
  // a surface without server-side search renders the chips inert.
  promoFacet?: string
  setPromoFacet?: (value: string) => void
}) {
  const trackRef = useRef<HTMLDivElement | null>(null)
  const pausedRef = useRef(false)
  const [activeDot, setActiveDot] = useState(0)
  const [overflows, setOverflows] = useState(false)

  const items = useMemo<StripItem[]>(() => {
    const out: StripItem[] = []
    for (const rule of promotionRules) {
      // A hidden-title rule still advertises its shape via the percent/
      // amount auto-wording? No -- hidden means hidden: the rule's
      // products still appear below as product cards with their cut
      // prices; only the named campaign chip is suppressed.
      if (!rule.show_title) continue
      const label = rule.title || promotionAutoLabel(rule)
      if (!label) continue
      out.push({ kind: 'rule', key: `rule-${rule.id}`, ruleId: rule.id, label, color: rule.badge_color || PROMO_FALLBACK_COLOR })
    }
    let taken = 0
    for (const product of products) {
      if (taken >= MAX_PRODUCT_ITEMS) break
      if (!isProductPromoted(product, promotionRules)) continue
      const saving = evaluatePromotionPricing(product, 1, promotionRules, Number(exchangeRate) || 4100)
      const tillUsd = tillPieceUsd(product, promotionRules, exchangeRate)
      // A saving written only in riel lowers the till's price though the rule above reads no dollar saving.
      const normalUsd = normalizePriceValue(product.selling_price_usd || 0)
      const evaluation = { ...saving, active: normalUsd > 0 ? tillUsd < normalUsd : saving.active }
      taken++
      out.push({
        kind: 'product',
        key: `product-${product.id}`,
        product,
        label: resolveProductNames(product).heading,
        priceText: showPrices && evaluation.active
          ? formatPrice(tillUsd, Number(product.selling_price_usd) > 0 ? undefined : Math.round(evaluation.unit_price_khr))
          : (evaluation.title || copy('promotionBadge', 'Promo')),
        color: evaluation.badge_color || PROMO_FALLBACK_COLOR,
      })
    }
    return out
  }, [products, promotionRules, copy, formatPrice, showPrices, exchangeRate])

  // The drift: nudge scrollLeft each frame, wrap at the end, hold still
  // while the visitor interacts. Also keeps the active dot in sync with
  // whatever is currently at the left edge.
  useEffect(() => {
    const track = trackRef.current
    if (!track || items.length === 0) return
    // WCAG 2.2.2 / prefers-reduced-motion: this strip moves on its own for as
    // long as the page is open, which is exactly the motion a visitor who has
    // asked their OS to reduce it does not want. The dots still work, so the
    // content stays fully reachable -- it just holds still.
    const reduceMotion = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    let raf = 0
    const step = () => {
      if (!reduceMotion && !pausedRef.current && track.scrollWidth > track.clientWidth) {
        const max = track.scrollWidth - track.clientWidth
        track.scrollLeft = track.scrollLeft >= max - 1 ? 0 : track.scrollLeft + DRIFT_PX_PER_FRAME
      }
      const children = Array.from(track.children) as HTMLElement[]
      let current = 0
      for (let i = 0; i < children.length; i++) {
        if (children[i].offsetLeft <= track.scrollLeft + 8) current = i
      }
      setActiveDot((previous) => (previous === current ? previous : current))
      setOverflows(track.scrollWidth > track.clientWidth)
      raf = window.requestAnimationFrame(step)
    }
    raf = window.requestAnimationFrame(step)
    return () => window.cancelAnimationFrame(raf)
  }, [items.length])

  if (items.length === 0) return null

  const jumpTo = (index: number) => {
    const track = trackRef.current
    const child = track?.children[index] as HTMLElement | undefined
    if (!track || !child) return
    pausedRef.current = true
    track.scrollTo({ left: child.offsetLeft, behavior: portalScrollBehavior() })
    // resume the drift shortly after the jump settles
    window.setTimeout(() => { pausedRef.current = false }, 2500)
  }

  return (
    <div className="mb-3">
      <div
        ref={trackRef}
        className="flex gap-2 overflow-x-auto overscroll-x-contain scroll-smooth [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        onPointerEnter={() => { pausedRef.current = true }}
        onPointerLeave={() => { pausedRef.current = false }}
        onTouchStart={() => { pausedRef.current = true }}
        onTouchEnd={() => { window.setTimeout(() => { pausedRef.current = false }, 2000) }}
      >
        {items.map((item) => item.kind === 'rule' ? (
          // The campaign colour is typed by the merchant in the portal editor,
          // so the old `text-white` on it was a coin flip: white on a pale
          // yellow chip is ~1.1:1 and the label disappears. Pick the better
          // ink and nudge the chip itself only as far as AA actually needs.
          // Pressed = the grid is narrowed to this campaign; the ring is the
          // only extra mark so the merchant colour still reads as the chip.
          <button
            key={item.key}
            type="button"
            disabled={!setPromoFacet}
            aria-pressed={promoFacet === `rule:${item.ruleId}`}
            onClick={() => setPromoFacet?.(promoFacet === `rule:${item.ruleId}` ? '' : `rule:${item.ruleId}`)}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-bold ${
              promoFacet === `rule:${item.ruleId}` ? 'ring-2 ring-[#23201b] ring-offset-1 dark:ring-neutral-100' : ''
            }`}
            style={{
              backgroundColor: ensureAccessibleSurface(item.color, 'text', PORTAL_MERCHANT_COLOR_DEFAULTS.promoRuleChip).background,
              color: ensureAccessibleSurface(item.color, 'text', PORTAL_MERCHANT_COLOR_DEFAULTS.promoRuleChip).color,
            }}
          >
            <BadgePercent className="h-3.5 w-3.5" aria-hidden="true" />
            {item.label}
          </button>
        ) : (
          <button
            key={item.key}
            type="button"
            onClick={() => openProductDetail?.(item.product)}
            className="inline-flex max-w-[14rem] shrink-0 items-center gap-1.5 rounded-full border border-stone-400 bg-white px-3 py-1.5 text-xs hover:border-[#7a5c22] dark:border-neutral-600 dark:bg-neutral-800 dark:hover:border-[#d6b56b]"
          >
            <span translate="no" className="notranslate detail-scroll-text font-medium text-[#23201b] dark:text-neutral-100">{item.label}</span>
            {/* Same merchant colour, used here as INK on the chip rather than
                as a fill, so it is darkened (light card) or lightened (dark
                card) until it clears 4.5:1 on the ground it actually lands on. */}
            <span
              translate="no"
              className="notranslate shrink-0 font-bold text-[color:var(--portal-promo-ink)] dark:text-[color:var(--portal-promo-ink-dark)]"
              style={{
                '--portal-promo-ink': readableInkOn(item.color, PORTAL_LIGHT_SURFACE),
                '--portal-promo-ink-dark': readableInkOn(item.color, '#262626'),
              } as CSSProperties}
            >
              {item.priceText}
            </span>
          </button>
        ))}
      </div>
      {/* Dots jump along a row that scrolls; when every offer is already on screen they are an empty block. */}
      {items.length > 1 && overflows ? (
        <div className="mt-1.5 flex items-center justify-center gap-1">
          {items.map((item, index) => (
            <button
              key={item.key}
              type="button"
              aria-label={`${copy('promoStripJump', 'Go to promotion')} ${index + 1}`}
              onClick={() => jumpTo(index)}
              className={`h-3 w-3 leading-none text-base ${index === activeDot ? 'text-amber-700 dark:text-amber-300' : 'text-slate-500 hover:text-slate-700 dark:text-neutral-400 dark:hover:text-neutral-200'}`}
            >
              ·
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
