import Sentences from '../shared/Sentences.tsx'
import { useApp } from '../../AppContext'
import BesideDivider from '../shared/BesideDivider.tsx'
import { useBesideWindow } from '../shared/besideWindow.ts'
import { canViewAcquisitionCosts } from '../../utils/acquisitionCostAccess.ts'
import { canViewSupplier } from '../../utils/supplierAccess.ts'
import ProductNameRail from '../shared/ProductNameRail'
import History from 'lucide-react/dist/esm/icons/history.js'
import { createPortal } from 'react-dom'
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.js'
import X from 'lucide-react/dist/esm/icons/x.js'
import Boxes from 'lucide-react/dist/esm/icons/boxes.js'
import ArrowRightLeft from 'lucide-react/dist/esm/icons/arrow-right-left.js'
import Layers from 'lucide-react/dist/esm/icons/layers.js'
import { useCopyFloat } from '../shared/CopyFloat.tsx'
import { calculateProductDiscount, priceText } from '../../utils/pricing.ts'
import { getVisibleProductBatches, isDepletedLot, mergeBranchLots } from '../../utils/productBatches.ts'
import { fmtDateOnly } from '../../utils/formatters'
import { getProductBatches, type ProductBatch } from '../../api/batchesTransport.ts'
import { getInventoryProductSalesFigures, type InventoryProductSalesFigures } from '../../api/inventoryTransport.ts'
import { rowHasSalesFigures, type InventorySalesFiguresScope } from './inventoryProductsQuery.ts'
import { captureActorReadScope, isActorReadScopeCurrent } from '../../api/actorReadScope.ts'
import { batchDisplayLabel } from '../../utils/batchLabel.ts'
import { useLowStockConfig } from '../../AppContext'
import { effectiveLowStockThreshold, stockLevelState } from '../../utils/lowStockSettings.ts'
import StockQty from './StockQty.tsx'
import { TOOLBAR_BUTTON_BASE, toolbarIconButtonClassName } from '../shared/toolbarButtonStyles.ts'
import CostCalculationFloat from '../shared/CostCalculationFloat.tsx'
import { Fragment, Suspense, useEffect, useState, type ReactNode } from 'react'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { branchStockLinesWorthShowing } from '../../utils/branchScope.ts'
import { productCost } from '../../utils/costDisplay.ts'

// Loaded when the float is opened. The field history is a rare read behind a
// permission tier; imported statically it joins this page's startup closure
// (tests/performanceBudgets.test.ts measures exactly that closure), so every
// operator would pay to download a float most of them never open.
const EntityRecordsFloat = lazyRetry(() => import('../shared/EntityRecordsFloat.tsx'), 'inventory-records-float')

type TranslateFn = (key: string) => string | undefined
type MoneyFormatter = (value: number) => string
type ProductAction = (product: InventoryProduct) => void

interface BranchStockEntry {
  branch_id?: string | number
  branch_name?: string
  branch_active?: unknown
  quantity?: number
}

// The product's lots are read when the detail opens: the list reads that feed
// this modal carry only the scalar batch_count, never the lots themselves.
const LOT_PAGE_SIZE = 8
type LotRead = { key: string; lots: ProductBatch[] } | { key: string; error: string }

interface InventoryProduct {
  name?: string
  sku?: string
  barcode?: string
  category?: string
  brand?: string
  supplier?: string
  unit?: string
  description?: string
  stock_quantity?: number
  low_stock_threshold?: number
  out_of_stock_threshold?: number
  purchase_price_usd?: number
  cost_price_usd?: number
  purchase_price_khr?: number
  selling_price_usd?: number
  selling_price_khr?: number
  wholesale_price_usd?: number
  wholesale_price_khr?: number
  // No special_price_*: the "VIP" tier it backed was deleted on 2026-09-04.
  qty_sold?: number
  revenue_usd?: number
  cogs_usd?: number
  branch_stock?: BranchStockEntry[]
  batch_count?: number
  [key: string]: unknown
}

// A row of a list read without sales figures reads its own figures when the window opens, under the list's branch and date window.
type FiguresRead = { key: string; figures: InventoryProductSalesFigures } | { key: string; error: string }

interface ProductDetailModalProps {
  product?: InventoryProduct | null
  /** Branch and date window of the list the row came from; null when that window is invalid (the Performance block then shows its error). */
  salesScope?: InventorySalesFiguresScope | null
  onClose: () => void
  // Both optional: Inventory.tsx passes undefined for whichever the
  // signed-in role's permission tier cannot perform, and an omitted
  // handler removes the button entirely rather than showing one that
  // 403s on click. See utils/permissionActions.ts.
  onAdjust?: ProductAction
  onTransfer?: ProductAction
  onViewHistory?: ProductAction
  onManageBatches?: ProductAction
  fmtUSD: MoneyFormatter
  fmtKHR: MoneyFormatter
  t?: TranslateFn
}

function getBranchStockKey(branchStock: BranchStockEntry, index: number): string {
  return String(branchStock.branch_id ?? `${branchStock.branch_name || 'branch'}-${index}`)
}

export default function ProductDetailModal({ product: p, salesScope, onClose, onAdjust, onTransfer, onViewHistory, onManageBatches, fmtUSD, fmtKHR, t }: ProductDetailModalProps) {
  const T = (key: string, fallback: string): string => (typeof t === 'function' ? t(key) : fallback) || fallback
  // Hooks run before the early return (Rules of Hooks): the lowstock lane
  // added this component's first hook below `if (!p) return null`, which was
  // unreachable from every current call site but a latent violation.
  const lowStockConfig = useLowStockConfig()
  const { user, getPermissionTier } = useApp() as { user: any; getPermissionTier: (key: string) => string }
  useBesideWindow(Boolean(p), false, onClose)
  const canViewCosts = canViewAcquisitionCosts(user)
  // Same four copyable product fields as the Products-side detail modal
  // (name, brand, supplier, barcode), same shared float. Declared with the
  // other hooks, above the early return.
  const copy = useCopyFloat(T)
  // P10-6: the calculated-cost float. Declared with the other hooks, above
  // the early return.
  const [costFloatOpen, setCostFloatOpen] = useState(false)
  // The product's field history. Its rows come from the audit trail, which is
  // read through the audit_log permission -- and at the 'view' tier that
  // endpoint answers with the CALLER'S OWN entries only. A list scoped to one
  // reader, presented as "this product's history", is a wrong answer, so the
  // affordance appears only where the reader would get the whole trail.
  const [fieldHistoryOpen, setFieldHistoryOpen] = useState(false)
  const canReadFieldHistory = getPermissionTier('audit_log') === 'full'
  // GET /api/batches is per branch, so a product's lots are read once for each
  // branch it has a stock line at and merged by lot. The answer is kept under
  // the key it was asked for, and dropped when the product, the branches, the
  // account or the server has changed since (a late answer shows nothing).
  const productId = Number(p?.id) || 0
  const lotBranchIds = (Array.isArray(p?.branch_stock) ? p.branch_stock : [])
    .map((line) => Number(line.branch_id))
    .filter((id, index, ids) => Number.isInteger(id) && id > 0 && ids.indexOf(id) === index)
  const lotBranchKey = lotBranchIds.join(',')
  const [lotsReloadKey, setLotsReloadKey] = useState(0)
  const lotReadKey = `${productId}|${lotBranchKey}|${lotsReloadKey}`
  const [lotRead, setLotRead] = useState<LotRead | null>(null)
  const [lotsExpandedFor, setLotsExpandedFor] = useState('')
  useEffect(() => {
    if (!productId || !lotBranchKey) return undefined
    let cancelled = false
    const scope = captureActorReadScope('inventory')
    const stale = () => cancelled || !isActorReadScopeCurrent(scope, false)
    Promise.all(lotBranchKey.split(',').map((branchId) => getProductBatches(productId, branchId)))
      .then((answers) => {
        if (stale()) return
        setLotRead({ key: lotReadKey, lots: mergeBranchLots(answers.map((answer) => (Array.isArray(answer?.batches) ? answer.batches : []))) })
      })
      .catch((error: unknown) => {
        if (stale()) return
        setLotRead({ key: lotReadKey, error: error instanceof Error ? error.message : '' })
      })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lotReadKey])
  const rowHasFigures = rowHasSalesFigures(p)
  const scopeKey = salesScope === null ? 'invalid' : JSON.stringify(salesScope ?? {})
  const [figuresReloadKey, setFiguresReloadKey] = useState(0)
  const figuresReadKey = `${productId}|${scopeKey}|${figuresReloadKey}`
  const [figuresRead, setFiguresRead] = useState<FiguresRead | null>(null)
  const readsFigures = productId > 0 && !rowHasFigures && salesScope !== null
  useEffect(() => {
    if (!readsFigures) return undefined
    const controller = new AbortController()
    const scope = captureActorReadScope('inventory')
    const stale = () => controller.signal.aborted || !isActorReadScopeCurrent(scope, false)
    getInventoryProductSalesFigures(productId, salesScope ?? {}, controller.signal)
      .then((answer) => {
        if (stale()) return
        if (!answer || Number(answer.id) !== productId || !rowHasSalesFigures(answer)) throw new Error('')
        setFiguresRead({ key: figuresReadKey, figures: answer })
      })
      .catch((error: unknown) => {
        if (stale()) return
        setFiguresRead({ key: figuresReadKey, error: error instanceof Error ? error.message : '' })
      })
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readsFigures, figuresReadKey])
  if (!p) return null

  const costPriceUsd = productCost(p, 'usd')
  const costPriceKhr = productCost(p, 'khr')
  const sellingPriceUsd = Number(p.selling_price_usd || 0)
  const sellingPriceKhr = Number(p.selling_price_khr || 0)
  const wholesalePriceUsd = Number(p.wholesale_price_usd || 0)
  const wholesalePriceKhr = Number(p.wholesale_price_khr || 0)
  const stockQuantity = Number(p.stock_quantity || 0)
  // Settings > Stock Alerts. This read used to fall back to 0 where every
  // other surface fell back to 10, so a product with no limit of its own was
  // green here and amber on the list it was opened from; going through the
  // shared rule removes the fork as well as honouring the owner's number.
  const lowStockThreshold = effectiveLowStockThreshold(lowStockConfig, p.low_stock_threshold)
  const stockPct = lowStockThreshold > 0
    ? Math.min(100, (stockQuantity / lowStockThreshold) * 100)
    : 100
  // This used to colour by `qty <= 0` / `qty <= low`, ignoring the product's own out-of-stock
  // threshold, so a product the list and the bell call "out" could be yellow here. The state now
  // comes from the one shared rule (stockLevelState) and the figure itself is the tinted pill.
  const stockLevel = stockLevelState(stockQuantity, p, lowStockConfig)
  const currentFiguresRead = figuresRead && figuresRead.key === figuresReadKey ? figuresRead : null
  const figures: InventoryProduct | InventoryProductSalesFigures | null = rowHasFigures ? p : currentFiguresRead && 'figures' in currentFiguresRead ? currentFiguresRead.figures : null
  const figuresError = rowHasFigures ? null : salesScope === null ? '' : currentFiguresRead && 'error' in currentFiguresRead ? currentFiguresRead.error : null
  const figuresLoading = readsFigures && currentFiguresRead == null
  const figureCogs = canViewCosts && typeof figures?.cogs_usd === 'number' ? Math.max(0, figures.cogs_usd) : null
  const figureRevenue = Math.max(0, Number(figures?.revenue_usd) || 0)
  const profit = figureRevenue - (figureCogs ?? 0)
  const stockValueUsd = stockQuantity <= 0 ? 0 : costPriceUsd === null ? null : stockQuantity * costPriceUsd
  const marginUsd = costPriceUsd === null || sellingPriceUsd <= 0 ? null : sellingPriceUsd - costPriceUsd
  const marginPct = marginUsd === null ? null : (marginUsd / sellingPriceUsd) * 100
  // One active branch: its chip and the Branches tile would only repeat the
  // product quantity, so they go (branchScope.ts).
  const allBranchStock = Array.isArray(p.branch_stock) ? p.branch_stock : []
  const branchStock = branchStockLinesWorthShowing(allBranchStock)
  const branchCount = branchStock.length
  const branchesCollapsed = allBranchStock.length > 0 && branchCount === 0
  const promotion = calculateProductDiscount(p)
  // includeEmpty: true -- same "day added" default-batch reasoning as the
  // Products surface detail modal (see utils/productBatches.ts): the full
  // detail view should still surface a fresh product's zero-stock starter
  // batch instead of showing an empty Batches section.
  const currentLotRead = lotRead && lotRead.key === lotReadKey ? lotRead : null
  const loadedLots = currentLotRead && 'lots' in currentLotRead ? currentLotRead.lots : null
  const lotsError = currentLotRead && 'error' in currentLotRead ? currentLotRead.error : null
  const lotsLoading = lotBranchKey !== '' && currentLotRead == null
  const visibleBatches = (loadedLots ? getVisibleProductBatches({ batches: loadedLots }, 'all', { includeEmpty: true }) : []) as ProductBatch[]
  const lotsExpanded = lotsExpandedFor === lotReadKey
  const shownBatches = lotsExpanded ? visibleBatches : visibleBatches.slice(0, LOT_PAGE_SIZE)
  const hiddenBatchCount = visibleBatches.length - shownBatches.length
  const batchCount = loadedLots ? visibleBatches.length : Number(p.batch_count || 0)
  const headerMeta: ReactNode[] = [
    p.brand ? <span className="whitespace-nowrap" {...copy(p.brand)}>{p.brand}</span> : null,
    p.category ? <span className="whitespace-nowrap text-blue-600 dark:text-blue-400">{p.category}</span> : null,
    p.barcode ? <span className="shrink-0 whitespace-nowrap font-mono" {...copy(p.barcode)}>{p.barcode}</span> : null,
    p.sku ? <span className="whitespace-nowrap font-mono">{p.sku}</span> : null,
  ].filter(Boolean)

  return createPortal(
    <>
    <div className="modal-viewport-safe window-close-room pointer-events-auto fixed inset-0 z-[1050] flex items-end justify-center overflow-y-auto bg-black/50 sm:items-center window-beside" onClick={onClose}>
      <div className="modal-panel-safe window-close-above flex w-full flex-col rounded-t-2xl bg-white shadow-2xl dark:bg-gray-800 sm:max-w-lg sm:rounded-2xl" onClick={(event) => event.stopPropagation()}>
        <div className="flex flex-shrink-0 items-center justify-between border-b border-gray-200 p-4 dark:border-gray-700">
          <div className="min-w-0 flex-1">
            <div className="min-w-0 font-bold text-gray-900 dark:text-white" {...copy(p.name)}><ProductNameRail name={String(p.name ?? '')} /></div>
            {/* One line that scrolls sideways, in the Products sheet's order:
                brand · category · barcode, then SKU. The unit shows beside
                the Current Stock figure, so it is not repeated here. */}
            {headerMeta.length ? (
              <div className="scroll-x-clean mt-0.5 text-xs text-gray-400" data-detail-meta-row="brand-category">
                {headerMeta.map((item, index) => (
                  <Fragment key={index}>
                    {index ? <span className="mx-1 text-gray-300" aria-hidden="true">·</span> : null}
                    {item}
                  </Fragment>
                ))}
              </div>
            ) : null}
          </div>
          <button type="button" onClick={onClose} className="window-close" aria-label={T('close', 'Close')}><X className="h-4 w-4" /></button>
        </div>

        <div className="modal-scroll space-y-3 p-4">
          <div className="rounded-xl bg-gray-50 p-3 dark:bg-gray-700/50">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-sm font-semibold text-gray-600 dark:text-gray-400">{T('current_stock', 'Current Stock')}</span>
              <span className="text-2xl font-bold"><StockQty qty={stockQuantity} product={p} config={lowStockConfig} className="font-bold" /> <span className="text-sm font-normal">{p.unit}</span></span>
            </div>
            <div className="mb-1 h-2 w-full rounded-full bg-gray-200 dark:bg-gray-600">
              <div
                className={`h-2 rounded-full transition-all ${stockLevel === 'out' ? 'bg-red-500' : stockLevel === 'low' ? 'bg-yellow-500' : 'bg-green-500'}`}
                style={{ width: `${Math.max(2, Math.min(100, stockPct))}%` }}
              />
            </div>
            <div className="grid grid-cols-2 gap-2 pt-1 text-center">
              {[
                { label: T('low_stock_threshold', 'Low stock threshold'), value: `${lowStockThreshold} ${p.unit || ''}` },
                { label: T('batches', 'Received dates'), value: String(batchCount || 0) },
              ].map((item) => (
                <div key={item.label} className="rounded-lg bg-white/80 px-2 py-1.5 dark:bg-slate-800/60">
                  <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">{item.value}</div>
                  <div className="mt-0.5 text-[10px] leading-tight text-gray-400">{item.label}</div>
                </div>
              ))}
            </div>
            {onViewHistory ? (
              <button
                type="button"
                onClick={() => onViewHistory(p)}
                className="mt-2 flex w-full items-center justify-between rounded-lg bg-white/80 px-2.5 py-1.5 text-left text-xs text-gray-500 transition-colors hover:bg-white hover:text-gray-700 dark:bg-slate-800/60 dark:text-gray-400 dark:hover:bg-slate-800 dark:hover:text-gray-200"
              >
                <span className="flex items-center gap-1.5">
                  <History className="h-3.5 w-3.5" />
                  {T('view_stock_history', 'View stock history (in, out, sales, returns, imports...)')}
                </span>
                <ChevronRight className="h-3.5 w-3.5 flex-shrink-0" />
              </button>
            ) : null}
            {/* Field history sits beside the stock history, because they are
                the two halves of one question. "View stock history" answers
                what MOVED; this answers what was EDITED -- the price, the
                barcode, the category -- who did it and what it was before.
                Until now a plain price edit left no trail any screen showed. */}
            {canReadFieldHistory && Number((p as { id?: unknown }).id) > 0 ? (
              <button
                type="button"
                data-product-field-history=""
                onClick={() => setFieldHistoryOpen(true)}
                className="mt-1 flex w-full items-center justify-between rounded-lg bg-white/80 px-2.5 py-1.5 text-left text-xs text-gray-500 transition-colors hover:bg-white hover:text-gray-700 dark:bg-slate-800/60 dark:text-gray-400 dark:hover:bg-slate-800 dark:hover:text-gray-200"
              >
                <span className="flex items-center gap-1.5">
                  <History className="h-3.5 w-3.5" />
                  {/* leading-relaxed: Khmer subscripts clip in a Latin line box. */}
                  <span className="leading-relaxed">{T('field_history', 'Records')}</span>
                </span>
                <ChevronRight className="h-3.5 w-3.5 flex-shrink-0" />
              </button>
            ) : null}
          </div>

          <div className="space-y-3">
            <div className={`grid ${canViewCosts ? 'grid-cols-2' : 'grid-cols-1'} gap-2 sm:gap-3`} data-detail-price-row="cost-wholesale">
              {canViewCosts ? <button
                type="button"
                onClick={() => setCostFloatOpen(true)}
                className="rounded-xl bg-red-50 p-3 text-left dark:bg-red-900/20"
                title={T('cost_breakdown_title', 'Calculated cost price')}
              >
                <div className="mb-1 text-xs font-semibold text-red-600 dark:text-red-400">{T('label_cost_purchase', 'Cost Price')}</div>
                <div className="text-sm font-semibold tabular-nums text-red-700 decoration-dotted underline-offset-2 hover:underline dark:text-red-300">{costPriceUsd === null ? '—' : fmtUSD(costPriceUsd)}</div>
                {costPriceKhr !== null ? <div className="text-xs text-gray-400">{fmtKHR(costPriceKhr)}</div> : null}
                {p.cost_needs_review === true ? <div className="mt-1 text-xs font-normal text-amber-700 dark:text-amber-400">{T('merge_cost_needs_review', 'Cost needs review')}</div> : null}
              </button> : null}
              <div className="rounded-xl bg-indigo-50 p-3 dark:bg-indigo-900/20">
                <div className="mb-1 text-xs font-semibold text-indigo-600 dark:text-indigo-400">{T('wholesale_price', 'Wholesale price')}</div>
                <div className="text-sm font-semibold tabular-nums text-indigo-700 dark:text-indigo-300">{wholesalePriceUsd > 0 ? priceText(fmtUSD, wholesalePriceUsd) : '—'}</div>
                {wholesalePriceKhr > 0 ? <div className="text-xs text-gray-400">{priceText(fmtKHR, wholesalePriceKhr)}</div> : null}
              </div>
            </div>
            <div className={`grid ${canViewCosts ? 'grid-cols-2' : 'grid-cols-1'} gap-2 sm:gap-3`} data-detail-price-row="selling-margin">
              <div className="rounded-xl bg-green-50 p-3 dark:bg-green-900/20">
                <div className="mb-1 text-xs font-semibold text-green-600 dark:text-green-400">{T('label_selling_price', 'Selling price')}</div>
                <div className="text-sm font-semibold tabular-nums text-green-700 dark:text-green-300">{priceText(fmtUSD, sellingPriceUsd)}</div>
                {sellingPriceKhr > 0 ? <div className="text-xs text-gray-400">{priceText(fmtKHR, sellingPriceKhr)}</div> : null}
              </div>
              {canViewCosts ? <div className="rounded-xl bg-emerald-50 p-3 dark:bg-emerald-900/20">
                <div className="mb-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400">{T('margin', 'Margin')}</div>
                <div className={`text-sm font-semibold tabular-nums ${marginUsd !== null && marginUsd < 0 ? 'text-yellow-600' : 'text-blue-600 dark:text-blue-400'}`}>
                  {marginUsd === null ? '—' : <>{fmtUSD(marginUsd)}<span className="ml-1 text-xs font-normal text-gray-400">{marginPct?.toFixed(1)}%</span></>}
                </div>
              </div> : null}
            </div>
            <div className="flex flex-wrap gap-1.5 text-center sm:gap-2">
              {[
                ...(canViewCosts ? [{ label: T('stock_val', 'Stock Value'), value: stockValueUsd === null ? '—' : fmtUSD(stockValueUsd), tone: 'text-slate-700 dark:text-slate-200', bg: 'bg-slate-50 dark:bg-slate-700/40' }] : []),
                ...(branchesCollapsed ? [] : [{ label: T('branches', 'Branches'), value: String(branchCount || 0), tone: 'text-violet-700 dark:text-violet-300', bg: 'bg-violet-50 dark:bg-violet-900/20' }]),
              ].map((item) => (
                <div key={item.label} className={`${item.bg} min-w-0 flex-1 rounded-xl px-2.5 py-2`}>
                  <div className={`text-xs font-bold ${item.tone}`}>{item.value}</div>
                  <div className="mt-0.5 text-[10px] text-gray-500">{item.label}</div>
                </div>
              ))}
            </div>
            {promotion.active ? (
              <div className="rounded-xl bg-rose-50 p-3 dark:bg-rose-950/30">
                <div className="mb-1 text-xs font-semibold text-rose-600 dark:text-rose-300">{T('discounts', 'Discounts')}</div>
                <div className="font-bold text-rose-700 dark:text-rose-200">{priceText(fmtUSD, promotion.applied_price_usd || 0)}</div>
                {(promotion.applied_price_khr || 0) > 0 ? <div className="text-xs text-gray-400">{priceText(fmtKHR, promotion.applied_price_khr || 0)}</div> : null}
              </div>
            ) : null}
          </div>

          <div className="beside-stack grid gap-2 sm:grid-cols-2 sm:gap-x-4">
            {([
              // Brand + barcode now live in the header row next to the
              // category/unit line -- kept out of this list to avoid
              // showing them twice.
              // Supplier is the one row here that is a copyable product
              // field; SKU is an identifier and description is prose.
              { label: T('label_supplier', 'Supplier'), value: canViewSupplier(user) ? p.supplier : undefined, copyable: true },
              { label: T('label_description', 'Description'), value: p.description },
            ] as Array<{ label: string; value?: string; copyable?: boolean }>).filter((row) => row.value).map((row) => (
              <div key={row.label} className="flex gap-2 text-sm">
                <span className="w-20 flex-shrink-0 pt-0.5 text-[11px] text-gray-400">{row.label}</span>
                <span className="break-all text-gray-700 dark:text-gray-300" {...(row.copyable ? copy(row.value) : {})}>{row.value}</span>
              </div>
            ))}
          </div>

          {(figuresLoading || figuresError != null || (figures && (Number(figures.qty_sold || 0) > 0 || Number(figures.revenue_usd || 0) > 0))) ? (
            <div data-detail-performance="true">
              <div className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-gray-500">{T('performance', 'Performance')} ({T('net_of_returns', 'net of returns')})</div>
              {figuresError != null ? (
                <div role="alert" className="ui-error flex items-center justify-between gap-2">
                  <span className="min-w-0 flex-1 leading-relaxed"><Sentences text={figuresError || T('failed_to_load_data', 'Not loaded')} /></span>
                  <button
                    type="button"
                    className={toolbarIconButtonClassName}
                    onClick={() => { setFiguresRead(null); setFiguresReloadKey((key) => key + 1) }}
                    aria-label={T('retry', 'Retry')}
                    title={T('retry', 'Retry')}
                  >
                    <RefreshCw className="h-4 w-4" />
                  </button>
                </div>
              ) : figuresLoading || !figures ? (
                <div className="rounded-xl bg-gray-50 px-3 py-2 text-center text-xs leading-relaxed text-gray-400 dark:bg-gray-800/40">{T('loading', 'Loading...')}</div>
              ) : (
                <div className="beside-pair grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
                  {[
                    { value: Math.max(0, Number(figures.qty_sold) || 0), label: T('net_sold', 'Net Sold'), className: 'text-blue-600', bg: 'bg-blue-50 dark:bg-blue-900/20' },
                    { value: fmtUSD(figureRevenue), label: T('revenue', 'Revenue'), className: 'text-green-600', bg: 'bg-green-50 dark:bg-green-900/20' },
                    ...(figureCogs !== null ? [{ value: fmtUSD(figureCogs), label: T('cogs', 'COGS'), className: 'text-orange-600', bg: 'bg-orange-50 dark:bg-orange-900/20' }] : []),
                    ...(figureCogs !== null ? [{ value: fmtUSD(profit), label: T('profit', 'Profit'), className: profit >= 0 ? 'text-purple-600' : 'text-red-600', bg: 'bg-purple-50 dark:bg-purple-900/20' }] : []),
                  ].map((item) => (
                    <div key={item.label} className={`${item.bg} rounded-xl px-2 py-2`}>
                      <div className={`text-xs font-bold ${item.className}`}>{item.value}</div>
                      <div className="text-[10px] text-gray-500">{item.label}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : null}

          {branchStock.length > 0 ? (
            // Match the primary Products detail row: the label keeps a
            // predictable narrow column while every complete branch value
            // stays on one chip in a single horizontally scrollable lane.
            // At 320px this prevents long English or Khmer names from
            // wrapping away from their quantity or colliding with the label.
            <div className="flex min-w-0 gap-2" data-detail-branch-row="true">
              <span className="w-16 flex-shrink-0 whitespace-nowrap pt-0.5 text-xs text-gray-400 sm:w-20">{T('branch', 'Branch')}</span>
              <div className="scroll-x-clean flex min-w-0 flex-1 flex-nowrap gap-1.5">
                {branchStock.map((branchStock, index) => (
                  <span
                    key={getBranchStockKey(branchStock, index)}
                    className="shrink-0 whitespace-nowrap rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-700 dark:bg-gray-700 dark:text-gray-300"
                  >
                    {branchStock.branch_name}: <span className="font-medium text-gray-900 dark:text-white">{branchStock?.quantity ?? 0} {p.unit}</span>
                  </span>
                ))}
              </div>
            </div>
          ) : null}

          {lotsLoading || lotsError != null || visibleBatches.length ? (
            <div data-detail-received-dates="true">
              <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500">{T('batches', 'Received dates')}</div>
              {lotsError != null ? (
                <div role="alert" className="ui-error flex items-center justify-between gap-2">
                  <span className="min-w-0 flex-1 leading-relaxed"><Sentences text={lotsError || T('failed_to_load_data', 'Not loaded')} /></span>
                  <button
                    type="button"
                    className={toolbarIconButtonClassName}
                    onClick={() => { setLotRead(null); setLotsReloadKey((key) => key + 1) }}
                    aria-label={T('retry', 'Retry')}
                    title={T('retry', 'Retry')}
                  >
                    <RefreshCw className="h-4 w-4" />
                  </button>
                </div>
              ) : lotsLoading ? (
                <div className="rounded-xl border border-amber-100 bg-amber-50/70 px-3 py-2 text-center text-xs leading-relaxed text-gray-400 dark:border-amber-900/50 dark:bg-amber-950/20">{T('loading', 'Loading...')}</div>
              ) : (
                <div className="space-y-2">
                  {/* Newest received first; sold-out lots come after the ones on
                      hand (getVisibleProductBatches) and are greyed: still
                      viewable history, not stock on hand. */}
                  {shownBatches.map((batch) => (
                    <div key={String(batch.id)} className={`rounded-xl border border-amber-100 bg-amber-50/70 px-3 py-2 dark:border-amber-900/50 dark:bg-amber-950/20 ${isDepletedLot(batch.quantity) ? 'opacity-50' : ''}`}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-amber-700 dark:text-amber-200">{batchDisplayLabel({ id: batch.id, lot_code: batch.lot_code ?? null, received_at: batch.received_at ?? null, batch_number: batch.batch_number ?? null }, T('batch', 'Received date'))}</span>
                        <span className="text-sm font-medium text-gray-900 dark:text-white">{batch.quantity} {p.unit}</span>
                      </div>
                      <div className="mt-0.5 text-xs text-gray-500 dark:text-gray-300">{batch.expiry_date ? fmtDateOnly(batch.expiry_date) : T('no_expiry', 'No expiry')}</div>
                    </div>
                  ))}
                  {hiddenBatchCount > 0 ? (
                    <button
                      type="button"
                      className="flex w-full items-center justify-center gap-1 rounded-lg py-1 text-[11px] text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-700/50"
                      onClick={() => setLotsExpandedFor(lotReadKey)}
                      aria-label={T('show_more', 'Show more')}
                      title={T('show_more', 'Show more')}
                    >
                      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>+{hiddenBatchCount}</span>
                    </button>
                  ) : null}
                </div>
              )}
            </div>
          ) : null}
        </div>

        {/* One row (owner button policy, 27 Sep): Adjust stock is the main
            action with icon + word at every width; Transfer and Received
            dates are icon-only with a translated tooltip. */}
        <div className="flex flex-shrink-0 items-center gap-2 border-t border-gray-200 px-3 py-2.5 dark:border-gray-700 sm:justify-end">
          {onTransfer ? (
            <button
              type="button"
              onClick={() => { onClose(); onTransfer(p) }}
              className={`btn-secondary ${TOOLBAR_BUTTON_BASE} w-10 shrink-0 px-0`}
              aria-label={T('transfer', 'Transfer')}
              title={T('transfer', 'Transfer')}
            >
              <ArrowRightLeft className="h-4 w-4" />
            </button>
          ) : null}
          {onManageBatches ? (
            <button
              type="button"
              onClick={() => { onClose(); onManageBatches(p) }}
              className={`btn-secondary ${TOOLBAR_BUTTON_BASE} w-10 shrink-0 px-0`}
              aria-label={T('manage_batches', 'Manage Received Dates')}
              title={T('manage_batches', 'Manage Received Dates')}
            >
              <Layers className="h-4 w-4" />
            </button>
          ) : null}
          {onAdjust ? (
            <button
              type="button"
              onClick={() => { onClose(); onAdjust(p) }}
              className={`btn-primary ${TOOLBAR_BUTTON_BASE} min-w-0 flex-1 sm:flex-none`}
            >
              <Boxes className="h-4 w-4 shrink-0" />
              <span className="truncate">{T('adjust_stock', 'Adjust Stock')}</span>
            </button>
          ) : null}
        </div>
      </div>
      <BesideDivider />
    </div>
    {canViewCosts && costFloatOpen ? (
      <CostCalculationFloat
        productId={Number((p as { id?: unknown }).id) || 0}
        productName={String(p.name || '')}
        onClose={() => setCostFloatOpen(false)}
        fmtUSD={fmtUSD}
        fmtKHR={fmtKHR}
        t={(key, fallback) => T(key, fallback)}
      />
    ) : null}
    {fieldHistoryOpen ? (
      <Suspense fallback={null}>
        <EntityRecordsFloat
          entity="product"
          entityId={Number((p as { id?: unknown }).id) || 0}
          subject={String(p.name || '')}
          createdAt={(p as { created_at?: string | null }).created_at}
          canViewCosts={canViewCosts}
          onClose={() => setFieldHistoryOpen(false)}
          t={(key) => (typeof t === 'function' ? (t(key) ?? key) : key)}
          fmtUSD={(value) => fmtUSD(Number(value))}
          fmtKHR={(value) => fmtKHR(Number(value))}
        />
      </Suspense>
    ) : null}
    </>,
    document.body,
  )
}
