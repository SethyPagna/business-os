import ProductNameRail from '../../shared/ProductNameRail'
import { useApp } from '../../../AppContext'
import { canViewAcquisitionCosts } from '../../../utils/acquisitionCostAccess.ts'
import type { PermissionUser } from '../../../utils/permissions.ts'
import X from 'lucide-react/dist/esm/icons/x.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import Plus from 'lucide-react/dist/esm/icons/plus.js'
import Pencil from 'lucide-react/dist/esm/icons/pencil.js'
import Boxes from 'lucide-react/dist/esm/icons/boxes.js'
import Layers from 'lucide-react/dist/esm/icons/layers.js'
import History from 'lucide-react/dist/esm/icons/history.js'
import { useId, useRef, useState, Suspense, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ProductImg, ProductImagePlaceholder } from '../shared/primitives'
import { useCopyFloat } from '../../shared/CopyFloat.tsx'
import { getContrastingTextColor } from '../../../utils/color.ts'
import { calculateProductDiscount, priceText } from '../../../utils/pricing.ts'
import { getVisibleProductBatches } from '../../../utils/productBatches.ts'
import { lazyRetry } from '../../../utils/lazyImport.ts'
import { ADMIN_MAX_PRODUCT_GALLERY_IMAGES } from '../helpers/productGalleryHelpers.ts'
import { useLowStockConfig } from '../../../AppContext'
import { effectiveLowStockThreshold } from '../../../utils/lowStockSettings.ts'
import { useDialogKeyboard } from '../../shared/useDialogKeyboard.ts'
import BesideDivider from '../../shared/BesideDivider.tsx'
import { useBesideWindow } from '../../shared/besideWindow.ts'
import { useVisualViewportInset } from '../../../utils/useVisualViewportInset.ts'
import { useInert } from '../../shared/useInert.ts'
import EntityLink, { type EntityNavigate } from '../../shared/EntityLink.tsx'
import { TOOLBAR_BUTTON_BASE } from '../../shared/toolbarButtonStyles.ts'
import CostCalculationFloat from '../../shared/CostCalculationFloat.tsx'
import CostValue from '../../shared/CostValue.tsx'
import { knownCost } from '../../../utils/costDisplay.ts'
import { branchStockLinesWorthShowing } from '../../../utils/branchScope.ts'
import { computeExpiryStatus } from '../../pos/posCore.ts'
import { fmtDateOnly } from '../../../utils/formatters.ts'
import { VALUE_TONE } from './ProductRowParts.tsx'
import { useProductBranchChoice } from '../../../utils/productBranchChoice.ts'

const ProductDescriptionDetailModal = lazyRetry(() => import('./ProductDescriptionDetailModal'), 'products-description-detail-modal')
// D3 (Part 422): the detail page's report sections (batch summary,
// movements with running balance, sales breakdown, suppliers) -- its own
// chunk, loaded only when a detail pane opens.
const ProductDetailReport = lazyRetry(() => import('./ProductDetailReport.tsx'), 'products-detail-report')
// With the report off (Inventory) the same Stock records open from their own chip and read nothing until then.
const StockRecordsFloat = lazyRetry(() => import('./ProductDetailStockRecords.tsx'), 'detail-stock-records-float')

// The links row's chip shape; ProductDetailReport's own chips use the same
// string (it is a lazy chunk, so importing a shared constant from it would pull
// it into this page's startup closure).
const LINK_CHIP = 'inline-flex h-8 max-w-full items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-xs transition-colors'

type Translate = (key: string) => string | undefined
type FormatMoney = (value: unknown) => string

type ColorLookupEntry = {
  color?: string
}

type ColorLookup = Record<string, ColorLookupEntry | undefined>
type BrandColorLookup = Record<string, string | undefined>

type BranchStockEntry = {
  branch_id?: string | number | null
  branch_name?: string
  branch_active?: unknown
  quantity?: unknown
}

type ProductDetailProduct = {
  name?: unknown
  sku?: string
  barcode?: string
  category?: string
  brand?: string
  supplier?: string
  unit?: string
  description?: string
  stock_quantity?: unknown
  out_of_stock_threshold?: unknown
  low_stock_threshold?: unknown
  purchase_price_usd?: unknown
  cost_price_usd?: unknown
  purchase_price_khr?: unknown
  cost_price_khr?: unknown
  selling_price_usd?: unknown
  selling_price_khr?: unknown
  // special_price_* is deliberately absent: the 2026-09-04 ruling deleted the
  // "VIP" tier (it was the wholesale price all along) and migration 0111 moved
  // its values into wholesale_price_*, leaving the old columns dead.
  wholesale_price_usd?: unknown
  wholesale_price_khr?: unknown
  discount_badge_color?: string
  discount_label?: string
  expiry_date?: string
  /** The product's own "expires soon" window in days (30 when unset); judged by computeExpiryStatus, as POS does. */
  expiry_alert_days?: unknown
  created_at?: string
  image_path?: string
  image_gallery?: unknown[]
  batches?: unknown
  branch_stock?: BranchStockEntry[]
  [key: string]: unknown
}

/**
 * Which groups of facts this viewer may see. Inventory wires this modal for viewers whose grants can cut stock or price: a field that is cut is not drawn at all (never a false 0 or $0).
 * Every key defaults to true, so Products passes nothing and behaves exactly as before. `cost` only ever narrows what canViewAcquisitionCosts already allows.
 */
export type ProductDetailVisible = Partial<Record<'stock' | 'price' | 'cost' | 'barcode' | 'brand' | 'category', boolean>>

type ProductDetailModalProps = {
  /** Fields this viewer may see (see ProductDetailVisible). Absent: all of them. */
  visible?: ProductDetailVisible
  /** Extra facts the caller owns (Inventory: check status, counted, last checked, last stock change, Fix stock, Sales), drawn under the product's own rows, above the links row. */
  children?: ReactNode
  /** Inventory's one window: with this set (null for no facts), prices, margin, identity rows and these facts fold behind an arrow on the dividing line, shut until pressed. Absent (Products): everything is in view. */
  fold?: ReactNode
  /** Draws the Stock line itself: Inventory puts its count beside the stock it is given. */
  renderStock?: (stock: ReactNode) => ReactNode
  /** A question asked from this window stands over it: the question alone takes the keyboard until it is answered. */
  covered?: boolean
  /** Something is typed or chosen in `fold` or `renderStock` (a count): beside the list the window then holds the page. */
  holdsPage?: boolean
  /** false: skip the detail report and the stock ledger reads (ProductDetailReport). Inventory never re-reads stock when a product opens. Default true. */
  report?: boolean
  p: ProductDetailProduct
  catMap?: ColorLookup
  unitMap?: ColorLookup
  brandColorMap?: BrandColorLookup
  fmtUSD: FormatMoney
  fmtKHR: FormatMoney
  // Delete lives inside the Edit flow (ProductForm's footer), not here.
  // Each action renders only when its callback is passed, so the caller's
  // permission check decides whether the button exists at all. Edit used to be
  // the one required prop, drawn for everyone: a role with View and no Edit was
  // handed a form it could type into and the Worker then refused the save.
  onEdit?: () => void
  onAddVariant?: () => void
  onDiscount?: () => void
  onAdjustStock?: () => void
  onClose: () => void
  onImageClick?: (imagePath: string, gallery: string[], index: number) => void
  onManageBatches?: () => void
  navigateTo?: EntityNavigate
  t?: Translate
}

type DetailRowProps = {
  label: string
  children: ReactNode
}

type PriceCellProps = {
  label: string
  children: ReactNode
}

// Both live outside the window: a component declared inside it is a new one on every redraw, which rebuilds the links in
// it and loses a tap that is under way.
// The word stands right beside its value (owner, 27 Dec: no gap between Stock and 0).
function Row({ label, children }: DetailRowProps) {
  return (
    <div className="flex min-w-0 items-baseline gap-1.5">
      <span className="shrink-0 text-xs leading-relaxed text-gray-500 dark:text-gray-400">{label}</span>
      <span className="min-w-0 flex-1 text-sm text-gray-800 dark:text-gray-200">{children}</span>
    </div>
  )
}

function PriceCell({ label, children }: PriceCellProps) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-1">
      <span className="shrink-0 text-xs leading-relaxed text-gray-500 dark:text-gray-400">{label}</span>
      <span className="min-w-0 text-sm font-medium tabular-nums">{children}</span>
    </div>
  )
}

export default function ProductDetailModal({
  visible,
  children,
  fold,
  renderStock,
  covered = false,
  holdsPage = false,
  report = true,
  p,
  unitMap,
  fmtUSD,
  fmtKHR,
  onEdit,
  onAddVariant,
  onAdjustStock,
  onClose,
  onImageClick,
  onManageBatches,
  navigateTo,
  t,
}: ProductDetailModalProps) {
  const { user, getPermissionTier, can } = useApp() as { user: PermissionUser; getPermissionTier: (key: string) => string; can?: (key: string, action: string) => boolean }
  // Owner, 5 Oct 2026 (evening): the sales / supplier history report is a Products sub-page; the Employee default
  // (products:history off) sees only the product's own information and images here. The Worker refuses the reads too.
  const canReadProductHistory = can ? can('products', 'history') : false
  // Cost needs BOTH the viewer's right (admin, or the grant) and the caller's word that this record carries a cost; the float behind it is the same `canViewCosts` below.
  const canViewCosts = canViewAcquisitionCosts(user) && visible?.cost !== false
  const showStock = visible?.stock !== false
  const showPrice = visible?.price !== false
  const showBarcode = visible?.barcode !== false
  const showBrand = visible?.brand !== false
  const showCategory = visible?.category !== false
  const [descriptionDetailOpen, setDescriptionDetailOpen] = useState(false)
  const folding = fold !== undefined
  const [unfolded, setUnfolded] = useState(false)
  const foldId = useId()
  // P10-6: the calculated-cost float.
  const [costFloatOpen, setCostFloatOpen] = useState(false)
  // The product's edits in Stock records come from the audit trail, read
  // through the audit_log permission, whose 'view' tier answers with the
  // CALLER'S OWN entries only; a list scoped to one reader presented as "this
  // product's history" is a wrong answer, so they appear only at the tier that
  // sees all of it.
  const canReadFieldHistory = getPermissionTier('audit_log') === 'full'
  const T = (key: string, fallback: string) => {
    const translated = typeof t === 'function' ? t(key) : ''
    return translated && translated !== key ? translated : fallback
  }
  // Name, brand, supplier and barcode all copy through the one shared
  // float: double-click on a pointer device, press-and-hold on touch.
  const copy = useCopyFloat(T)
  const productName = String(p.name || '')
  // The keyboard contract of a dialog (focus in, Tab inside, Escape out, focus back to the row) where the person types in this window. A float opened from it takes the first Escape; the cost float may be sending, so only its own buttons close it.
  const panelRef = useRef<HTMLDivElement | null>(null)
  // The window rises above a phone keyboard: Inventory counts in it.
  useVisualViewportInset()
  const held = holdsPage || covered
  const pageFree = useBesideWindow(true, held, onClose)
  const [takesFocus] = useState(!pageFree)
  useDialogKeyboard(panelRef, { enabled: folding, trap: takesFocus, promptOpen: false, onPromptEscape: () => {}, onEscape: () => { if (costFloatOpen) return; if (descriptionDetailOpen) setDescriptionDetailOpen(false); else onClose() } })
  useInert(panelRef, covered, true)
  // One active branch: its chip would only repeat the quantity above.
  const branchStockLines = showStock ? branchStockLinesWorthShowing(p.branch_stock || []) : []
  // The catalog cost column decides known vs unknown; the purchase column is a default-0 mirror and only stands in when the record carries no cost key.
  const costUsdValue = knownCost(p.cost_price_usd !== undefined ? p.cost_price_usd : p.purchase_price_usd)
  const purchaseKhr = knownCost(p.cost_price_khr !== undefined ? p.cost_price_khr : p.purchase_price_khr)
  const sellingUsd = Number(p.selling_price_usd || 0)
  const wholesaleUsd = Number(p.wholesale_price_usd || 0)
  const wholesaleKhr = Number(p.wholesale_price_khr || 0)
  const sellingKhr = Number(p.selling_price_khr || 0)
  const stockQuantity = Number(p.stock_quantity || 0)
  const outOfStockThreshold = Number(p.out_of_stock_threshold || 0)
  // Settings > Stock Alerts -- the same number the row behind this modal was
  // coloured by, so opening a product cannot change its verdict.
  const lowStockThreshold = effectiveLowStockThreshold(useLowStockConfig(), p.low_stock_threshold)
  const promotion = calculateProductDiscount(p)
  const marginUsd = costUsdValue === null ? 0 : sellingUsd - costUsdValue
  const marginPct = sellingUsd > 0 ? (marginUsd / sellingUsd) * 100 : 0
  const gallery = Array.isArray(p?.image_gallery) && p.image_gallery.length
    ? p.image_gallery.filter((imagePath): imagePath is string => Boolean(imagePath)).slice(0, ADMIN_MAX_PRODUCT_GALLERY_IMAGES)
    : (p?.image_path ? [p.image_path] : [])
  const primaryImage = gallery[0] || ''
  const unitColor = p.unit ? unitMap?.[p.unit]?.color || '' : ''
  const expiryDate = String(p.expiry_date || '').trim()
  const expiryDay = expiryDate.match(/^\d{4}-\d{2}-\d{2}/)?.[0]
  // The one expiry rule (POS and the dashboard use it too): the product's OWN alert window (expiry_alert_days, 30 when unset), not a fixed 30 days.
  const expiryInfo = expiryDay ? computeExpiryStatus(expiryDay, p.expiry_alert_days) : null
  const expiryDaysLeft = expiryInfo ? expiryInfo.daysRemaining : null
  const expiryTier = expiryInfo ? (expiryInfo.status === 'expiring' ? 'soon' : expiryInfo.status) : 'ok'
  const daysText = (count: number) => T('product_expiry_days_short', '{count}d').replace('{count}', String(count))
  // includeEmpty: true -- every product gets a "day added" batch at
  // creation (seedInitialBatchForNewProduct) that legitimately starts at 0
  // stock; the full detail view is the one place that should still count it.
  const visibleBatches = getVisibleProductBatches(p, 'all', { includeEmpty: true })
  // The list read attaches a scalar `batch_count` instead of the full array
  // (see cloudflare/src/lib/productBatches.ts's attachBatchCounts), so a
  // detail opened straight from a list row has the number but not the rows.
  const productId = Number(p.id)
  // `batch_count` counts only the dates that hold stock; the report knows the dates with none, so its total wins.
  const [batchTotal, setBatchTotal] = useState<{ productId: number; count: number } | null>(null)
  const batchCount = batchTotal?.productId === productId ? batchTotal.count : visibleBatches.length || Number((p as { batch_count?: unknown }).batch_count || 0)
  const showHistory = report && productId > 0 && canReadProductHistory
  // A viewer shown no stock (a blind count) gets no list of stock figures either.
  const ownRecords = !report && showStock && productId > 0 && (canReadProductHistory || canReadFieldHistory)
  const [recordsOpen, setRecordsOpen] = useState(false)
  // Without the report nothing says whether a date with no stock exists, so the chip stays while the window can open.
  const showBatchChip = batchCount > 0 || (!showHistory && !!onManageBatches && productId > 0)
  // The branch choice of this product lasts while its details are open.
  useProductBranchChoice(productId)
  // Received dates leads the links row; the report renders it first inside its
  // own chip row (and so does its loading fallback).
  const leadingPills = (
    <>
      {showBatchChip ? (
        <button
          type="button"
          onClick={onManageBatches}
          disabled={!onManageBatches}
          className={`${LINK_CHIP} bg-amber-50/70 text-amber-700 hover:bg-amber-50 disabled:cursor-default dark:bg-amber-950/20 dark:text-amber-200 dark:hover:bg-amber-950/30`}
        >
          <Layers className="h-3.5 w-3.5 shrink-0" />
          <span className="detail-scroll-text min-w-0 leading-relaxed">{T('batches', 'Received dates')}</span>
          {batchCount > 0 ? <span className="text-amber-500/80 dark:text-amber-300/70">({batchCount})</span> : null}
        </button>
      ) : null}
    </>
  )

  const identityRows = (
    <>
                <div className="grid grid-cols-1 gap-y-1.5">
                  {p.sku ? <Row label={T('sku', 'SKU')}><span className="font-mono">{p.sku}</span></Row> : null}
                  {p.supplier ? <Row label={T('label_supplier', 'Supplier')}><EntityLink className="text-inherit no-underline hover:text-inherit hover:no-underline" page="contacts" anchor="hub:contacts:suppliers" search={p.supplier} navigate={navigateTo} title={T('open_supplier', 'Open supplier')}><span {...copy(p.supplier)}>{p.supplier}</span></EntityLink></Row> : null}
                  {expiryDate ? (
                    <Row label={T('product_expiry_date', 'Expiry')}>
                      <span data-expiry={expiryTier} className={expiryTier === 'expired' ? 'text-red-600 dark:text-red-300' : expiryTier === 'soon' ? 'text-amber-600 dark:text-amber-300' : undefined}>
                        {fmtDateOnly(expiryDate)}
                        {expiryDaysLeft != null ? ' ' : null}
                        {expiryDaysLeft != null ? (
                          // leading-relaxed: Khmer needs more line room than Latin text.
                          <span className="ml-2 text-xs leading-relaxed">
                            {expiryTier === 'expired'
                              ? `${T('expired', 'Expired')} · ${daysText(Math.abs(expiryDaysLeft))}`
                              : expiryTier === 'soon'
                                ? `${T('expiring_soon', 'Expiring soon')} · ${daysText(expiryDaysLeft)}`
                                : daysText(expiryDaysLeft)}
                          </span>
                        ) : null}
                      </span>
                    </Row>
                  ) : null}
                </div>

                {branchStockLines.length > 0 ? (
                  <Row label={T('branch', 'Branch')}>
                    <div className="scroll-x-clean flex min-w-0 flex-nowrap gap-1.5">
                      {branchStockLines.map((bs) => {
                        const branchQuantity = Number(bs.quantity || 0)
                        return (
                        <span
                          key={bs.branch_id || bs.branch_name}
                          className={`shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-xs ${
                            branchQuantity > 0
                              ? 'bg-green-100 text-green-700 dark:bg-green-900/30'
                              : 'bg-gray-100 text-gray-400 dark:bg-gray-700'
                          }`}
                        >
                          <EntityLink page="branches" anchor="hub:branches:overview" navigate={navigateTo}>{bs.branch_name}</EntityLink>: {branchQuantity}
                        </span>
                        )
                      })}
                    </div>
                  </Row>
                ) : null}

                {/* One line with an ellipsis; the whole value opens the
                    formatted reader. Not a sideways scroller: a scrolled-away
                    box read as a description missing its first letters. */}
                {p.description ? (
                  <Row label={T('label_description', 'Description')}>
                    <button
                      type="button"
                      onClick={() => setDescriptionDetailOpen(true)}
                      className="block w-full min-w-0 truncate rounded text-left"
                      title={T('view_full_description', 'View full description')}
                      aria-label={T('view_full_description', 'View full description')}
                    >
                      {p.description}
                    </button>
                  </Row>
                ) : null}
    </>
  )
  const priceLine = (
    <>
                {/* Selling, wholesale, cost, in that order on one line (owner, 27 Dec). Without the cost right there is no cost and no margin. */}
                {canViewCosts || showPrice ? <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5" data-detail-price-row="prices">
                  {showPrice ? <PriceCell label={T('selling', 'Selling')}>
                    <span className={VALUE_TONE.selling}>{priceText(fmtUSD, sellingUsd)}</span>
                    {sellingKhr > 0 ? <span className="ml-2 text-xs font-normal text-gray-400">{priceText(fmtKHR, sellingKhr)}</span> : null}
                  </PriceCell> : null}
                  {showPrice ? <PriceCell label={T('wholesale_short', 'Wholesale')}>
                    {(wholesaleUsd > 0 || wholesaleKhr > 0) ? (
                      <>
                        <span className={VALUE_TONE.wholesale}>{priceText(fmtUSD, wholesaleUsd)}</span>
                        {wholesaleKhr > 0 ? <span className="ml-2 text-xs font-normal text-gray-400">{priceText(fmtKHR, wholesaleKhr)}</span> : null}
                      </>
                    ) : <span className="text-gray-300 dark:text-gray-600">—</span>}
                  </PriceCell> : null}
                  {canViewCosts ? <PriceCell label={T('cost', 'Cost')}>
                    <button type="button" onClick={() => setCostFloatOpen(true)} className={`text-left ${VALUE_TONE.cost} decoration-dotted underline-offset-2 hover:underline`} title={T('cost_breakdown_title', 'Calculated cost price')} aria-label={T('cost_breakdown_title', 'Calculated cost price')}><CostValue value={costUsdValue} fmt={fmtUSD} t={(key) => T(key, '')} /></button>
                    {purchaseKhr !== null && (purchaseKhr > 0 || !costUsdValue) ? <span className="ml-2 text-xs font-normal text-gray-400">{fmtKHR(purchaseKhr)}</span> : null}
                    {p.cost_needs_review === true ? <span className="mt-1 block text-xs font-normal text-amber-700 dark:text-amber-400">{T('merge_cost_needs_review', 'Cost needs review')}</span> : null}
                  </PriceCell> : null}
                  {showPrice && canViewCosts ? <PriceCell label={T('label_margin', 'Margin')}>
                    {costUsdValue !== null && sellingUsd > 0 ? (
                      <>
                        {/* A negative margin keeps its warning colour; every other money colour is the shared tone. */}
                        <span className={marginUsd >= 0 ? VALUE_TONE.margin : 'text-yellow-600 dark:text-yellow-400'}>{fmtUSD(marginUsd)}</span>
                        <span className="ml-2 text-xs font-normal text-gray-400">{marginPct.toFixed(1)}%</span>
                      </>
                    ) : <span className="text-gray-300 dark:text-gray-600">—</span>}
                  </PriceCell> : null}
                </div> : null}
    </>
  )
  const discountLine = showPrice && promotion.active ? (
                  <Row label={T('product_discount', 'Discounts')}>
                    <span className="text-rose-600 dark:text-rose-300">{priceText(fmtUSD, promotion.applied_price_usd)}</span>
                    {promotion.applied_price_khr > 0 ? <span className="ml-2 text-xs text-gray-400">{priceText(fmtKHR, promotion.applied_price_khr)}</span> : null}
                    <span className="ml-2 rounded-full px-2 py-0.5 text-xs font-semibold text-white" style={{ backgroundColor: p.discount_badge_color || '#e11d48' }}>
                      {p.discount_label || `${promotion.percent_off || 0}%`}
                    </span>
                  </Row>
                ) : null
  // Stock, unit and status on ONE row (owner, 30 Sep): the badge needs no "Status" label of its own. A viewer whose grants cut stock sees no stock row at all, never a false 0.
  const stockLine = showStock ? (
                <Row label={folding ? T('stock', 'Stock') : T('label_stock', 'Stock')}>
                  <strong className="text-gray-900 dark:text-white">{stockQuantity}</strong>
                  {p.unit ? (
                    unitColor ? (
                      <EntityLink page="products" anchor="hub:products:products" focus={{ unit: p.unit }} navigate={navigateTo} title={T('open_unit_products', 'Open products using this unit')} className="ml-2 text-inherit no-underline hover:text-inherit">
                        <span className="inline-flex rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: unitColor, color: getContrastingTextColor(unitColor) }}>
                          {p.unit}
                        </span>
                      </EntityLink>
                    ) : (
                      <EntityLink page="products" anchor="hub:products:products" focus={{ unit: p.unit }} navigate={navigateTo} title={T('open_unit_products', 'Open products using this unit')} className="ml-1 text-inherit no-underline hover:text-inherit">{p.unit}</EntityLink>
                    )
                  ) : null}
                  {stockQuantity <= outOfStockThreshold ? (
                    <span className="badge-red ml-2">{T('out_of_stock', 'No stock')}</span>
                  ) : stockQuantity <= lowStockThreshold ? (
                    <span className="badge-yellow ml-2">{T('low_stock', 'Low stock')}</span>
                  ) : (
                    <span className="badge-green ml-2">{T('in_stock', 'In stock')}</span>
                  )}
                </Row>
  ) : null

  const modal = (
    <>
    {/* This sheet renders at the body-level overlay layer so the fixed app
        header and bottom navigation cannot cover its rows or footer; the
        safe viewport classes keep every control inside the usable screen.

        The child floats (description, field history, cost calculation) are
        SIBLINGS of this overlay, never children -- see the note after it. */}
    <div className={`modal-viewport-safe window-close-room pointer-events-auto fixed inset-0 z-[1050] flex items-end justify-center overflow-y-auto bg-black/50 sm:items-center sm:p-4 window-beside ${held ? 'window-beside-held' : ''}`} onClick={onClose}>
      <div ref={panelRef} {...(folding ? { role: 'dialog', 'aria-modal': pageFree ? undefined : true, 'aria-label': productName, tabIndex: -1 } : {})} className={`modal-panel-safe window-close-above flex w-full flex-col rounded-t-2xl bg-white shadow-2xl ${folding ? 'outline-none sm:max-w-lg' : 'sm:max-w-3xl'} sm:rounded-2xl dark:bg-gray-800`} onClick={(event) => event.stopPropagation()}>
        {/* items-start + gap-3: the thumbnail sits by the first title line
            and the gap is the guaranteed space before the X. */}
        <div className={`flex items-start gap-3 px-4 ${folding ? 'pb-2 pt-3' : 'border-b border-gray-200 py-3 dark:border-gray-700'}`}>
          <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-gray-100 text-xl dark:bg-gray-700">
            {primaryImage ? (
              <ProductImg
                src={primaryImage}
                alt={productName}
                className="h-full w-full cursor-zoom-in object-contain p-0.5"
                onClick={(event) => {
                  event.stopPropagation()
                  onImageClick?.(primaryImage, gallery, 0)
                }}
              />
            ) : (
              <ProductImagePlaceholder compact className="h-full w-full rounded-lg" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="min-w-0 font-bold text-gray-900 dark:text-white" {...copy(productName)}>
              <EntityLink className="text-inherit no-underline hover:text-inherit hover:no-underline" page="products" anchor="hub:products:products" search={productName} navigate={navigateTo} title={T('open_product', 'Open product')}><ProductNameRail name={productName} /></EntityLink>
            </div>
            {/* Barcode (its value alone), brand, category, on ONE line that scrolls sideways
                when long (scroll-x-clean has no touch-action, so a vertical
                swipe here still scrolls the sheet). SKU is a body row. */}
            {(showBarcode && p.barcode) || (showBrand && p.brand) || (showCategory && p.category) ? (
              <div className="scroll-x-clean mt-0.5 text-xs text-gray-500 dark:text-gray-400" data-detail-meta-row="barcode-brand-category">
                {showBarcode && p.barcode ? <span title={T('barcode', 'Barcode')}><span className="sr-only">{T('barcode', 'Barcode')} </span><EntityLink className="text-inherit no-underline hover:text-inherit hover:no-underline" page="products" anchor="hub:products:products" search={p.barcode} navigate={navigateTo} title={T('open_product', 'Open product')}><span className="whitespace-nowrap font-mono" {...copy(p.barcode)}>{p.barcode}</span></EntityLink></span> : null}
                {showBarcode && p.barcode && ((showBrand && p.brand) || (showCategory && p.category)) ? <span className="mx-1 text-gray-300" aria-hidden="true">·</span> : null}
                {showBrand && p.brand ? <span className="whitespace-nowrap" {...copy(p.brand)}><EntityLink className="text-inherit no-underline hover:text-inherit hover:underline" page="products" anchor="hub:products:products" focus={{ brand: p.brand }} navigate={navigateTo} title={T('open_product', 'Open product')}>{p.brand}</EntityLink></span> : null}
                {showBrand && p.brand && showCategory && p.category ? <span className="mx-1 text-gray-300" aria-hidden="true">·</span> : null}
                {showCategory && p.category ? <span className="whitespace-nowrap"><EntityLink className="text-inherit no-underline hover:text-inherit hover:underline" page="products" anchor="hub:products:products" focus={{ category: p.category }} navigate={navigateTo} title={T('open_product', 'Open product')}>{p.category}</EntityLink></span> : null}
              </div>
            ) : null}
          </div>
          <button type="button" onClick={onClose} aria-label={T('close', 'Close')} className="window-close">
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        {/* Owner, 27 Dec: prices, margin and the check facts are folded; the arrow is a bulge of the dividing line, one with it. */}
        {folding ? (
          <>
            <div id={foldId} hidden={!unfolded} data-detail-fold="" className="max-h-[calc(45*var(--app-vh))] shrink-0 space-y-1.5 overflow-auto px-4 pb-2 pt-1">
              {priceLine}
              {discountLine}
              {identityRows}
              {fold}
            </div>
            <div className="relative h-5 shrink-0 border-t border-gray-200 dark:border-gray-700" data-detail-fold-line="">
              <button type="button" aria-expanded={unfolded} aria-controls={foldId} aria-label={T('details', 'Details')} title={T('details', 'Details')} onClick={() => setUnfolded((value) => !value)}
                className="absolute -top-px left-1/2 z-[1] flex h-5 w-[4.5rem] -translate-x-1/2 items-end justify-center text-gray-600 before:absolute before:-inset-x-4 before:-bottom-2 before:-top-4 before:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:text-gray-300">
                <svg viewBox="0 0 72 20" preserveAspectRatio="none" aria-hidden="true" className="absolute inset-0 h-full w-full fill-white stroke-gray-200 dark:fill-gray-800 dark:stroke-gray-700"><path d="M0 .5C18 .5 14 19.5 32 19.5H40C58 19.5 54 .5 72 .5" /></svg>
                <ChevronDown className={`relative mb-0.5 h-4 w-4 ${unfolded ? 'rotate-180' : ''}`} aria-hidden="true" />
              </button>
            </div>
          </>
        ) : null}

        <div className="flex min-h-0 flex-1 flex-col">
          <div className={`beside-body min-h-0 flex-1 space-y-2.5 overflow-auto px-4 ${folding ? 'pb-3 pt-1' : 'py-3'}`}>
            {folding ? (renderStock ? renderStock(stockLine) : stockLine) : (
              // Phones: one column. sm and up: identity rows left, prices and stock right, split by a thin divider; the links row spans both.
              <div className="beside-stack grid grid-cols-1 gap-y-2.5 sm:grid-cols-2 sm:gap-x-5 sm:divide-x sm:divide-gray-100 dark:sm:divide-gray-700">
                <div className="min-w-0 space-y-2.5 sm:pr-5">{identityRows}</div>
                <div className="min-w-0 space-y-2.5 border-t border-gray-100 pt-2.5 dark:border-gray-700 sm:border-t-0 sm:pl-5 sm:pt-0">
                  {priceLine}
                  {renderStock ? renderStock(stockLine) : stockLine}
                  {discountLine}
                </div>
              </div>
            )}

            {/* The caller's own part under the product rows (Inventory's Fix stock and Sales). Absent for Products: nothing is drawn. */}
            {children ? <div className={folding ? '' : 'border-t border-gray-100 pt-2.5 dark:border-gray-700'} data-detail-extra="">{children}</div> : null}

            {/* The links row, rendered ONCE at every width (it used to mount
                the report twice, one copy hidden by CSS, so every open fetched
                it twice). Content-sized chips wrap to a second line on phones. */}
            {report && (showHistory || (canReadFieldHistory && productId > 0)) ? (
              <div className="border-t border-gray-100 pt-2.5 dark:border-gray-700" data-detail-links-row="">
                <Suspense fallback={<div className="flex flex-wrap gap-1.5">{leadingPills}</div>}>
                  <ProductDetailReport productId={productId} barcode={p.barcode} t={t || (() => undefined)} fmtUSD={fmtUSD} fmtKHR={fmtKHR} leadingPills={leadingPills}
                    history={showHistory} audit={canReadFieldHistory} createdAt={p.created_at} canViewCosts={canViewCosts} onLeave={onClose} onBatchTotal={(count) => setBatchTotal({ productId, count })} />
                </Suspense>
              </div>
            ) : showBatchChip || ownRecords ? (
              <div className="flex flex-wrap gap-1.5 border-t border-gray-100 pt-2.5 dark:border-gray-700" data-detail-links-row="">
                {showBatchChip ? leadingPills : null}
                {ownRecords ? (
                  <button type="button" data-product-stock-records="" onClick={() => setRecordsOpen(true)} className={`${LINK_CHIP} bg-orange-50 text-orange-700 hover:bg-orange-100 dark:bg-orange-900/20 dark:text-orange-300`}>
                    <History className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span className="detail-scroll-text min-w-0 leading-relaxed">{T('stock_records', 'Stock records')}</span>
                  </button>
                ) : null}
              </div>
            ) : null}
            {recordsOpen && ownRecords ? (
              <Suspense fallback={null}>
                <StockRecordsFloat productId={productId} subject={productName} createdAt={p.created_at} canViewCosts={canViewCosts}
                  onClose={() => setRecordsOpen(false)} onLeave={() => { setRecordsOpen(false); onClose() }}
                  t={(key) => t?.(key)} fmtUSD={(value) => fmtUSD(Number(value))} fmtKHR={(value) => String(fmtKHR ? fmtKHR(Number(value)) : value)} />
              </Suspense>
            ) : null}
          </div>

          {/* One row at every width (owner button policy, 27 Sep): Edit is the
              main action with icon + word; Add variant and Adjust stock are
              icon-only with a translated tooltip. */}
          {onEdit || onAddVariant || onAdjustStock ? (
            <div className="flex items-center gap-2 border-t border-gray-200 px-3 py-2.5 dark:border-gray-700 sm:justify-end">
              {onAddVariant ? (
                <button
                  type="button"
                  className={`btn-secondary ${TOOLBAR_BUTTON_BASE} w-10 shrink-0 px-0`}
                  onClick={onAddVariant}
                  aria-label={T('add_variant', 'Add variant')}
                  title={T('add_variant', 'Add variant')}
                >
                  <Plus className="h-4 w-4" />
                </button>
              ) : null}
              {onAdjustStock ? (
                <button
                  type="button"
                  className={`btn-secondary ${TOOLBAR_BUTTON_BASE} w-10 shrink-0 px-0`}
                  onClick={onAdjustStock}
                  aria-label={T('adjust_stock', 'Adjust stock')}
                  title={T('adjust_stock', 'Adjust stock')}
                >
                  <Boxes className="h-4 w-4" />
                </button>
              ) : null}
              {onEdit ? (
                <button
                  type="button"
                  className={`btn-primary ${TOOLBAR_BUTTON_BASE} min-w-0 flex-1 sm:flex-none`}
                  onClick={onEdit}
                >
                  <Pencil className="h-4 w-4 shrink-0" />
                  <span className="truncate">{T('edit', 'Edit')}</span>
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      <BesideDivider />
    </div>
    {/* Owner, 25 Sep 2026: opening a specific record from this sheet "goes
        back to the default view instead of showing that record, with no
        before/after". Root cause: these floats used to render INSIDE the
        overlay <div> above, whose onClick is onClose. Every float here is a
        portal, but React bubbles synthetic events through the COMPONENT tree,
        not the DOM -- so pressing a row in the Field history float (or
        anything in the cost or description float) bubbled up to that onClick
        and closed the whole product sheet, unmounting the float with it.
        Inventory's ProductDetailModal and POS's ProductDetailSheet already
        render theirs as siblings of the overlay; this is the same shape. */}
      {descriptionDetailOpen ? (
        <Suspense fallback={null}>
          <ProductDescriptionDetailModal
            productName={productName}
            description={p.description}
            category={p.category}
            brand={p.brand}
            onClose={() => setDescriptionDetailOpen(false)}
            t={t}
          />
        </Suspense>
      ) : null}
      {canViewCosts && costFloatOpen ? (
        <CostCalculationFloat
          productId={Number((p as { id?: unknown }).id) || 0}
          productName={productName}
          onClose={() => setCostFloatOpen(false)}
          fmtUSD={fmtUSD}
          fmtKHR={fmtKHR}
          t={(key, fallback) => T(key, fallback)}
        />
      ) : null}
    </>
  )

  if (typeof document === 'undefined') return modal
  return createPortal(modal, document.body)
}
