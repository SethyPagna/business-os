import Sentences from '../shared/Sentences.tsx'
import ProductNameRail from '../shared/ProductNameRail'
import { Fragment, useMemo, useState, type ReactNode } from 'react'
import { defaultInventoryColumns, inventoryTableMinWidthRem } from './config/inventoryTableColumns.ts'
import ExternalLink from 'lucide-react/dist/esm/icons/external-link.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.js'
import PaginationControls, { TopPager } from '../shared/PaginationControls.tsx'
import { buildProductGroups } from '../../utils/productGrouping.ts'
import CostCalculationFloat from '../shared/CostCalculationFloat.tsx'
import PendingReviewSync from '../shared/PendingReviewSync.tsx'
import PendingReviewTag from '../shared/PendingReviewTag.tsx'
import StockQty from './StockQty.tsx'
import UnmergedTwinTag from '../products/UnmergedTwinTag.tsx'
import { unmergedTwinHint } from '../products/unmergedTwinHint.ts'
import { productCost } from '../../utils/costDisplay.ts'
import { useApp } from '../../app/AppContextCore.tsx'
import { useTwinDismissals } from '../shared/useTwinDismissalsLoader.ts'
import { canViewAcquisitionCosts } from '../../utils/acquisitionCostAccess.ts'
import type { PermissionUser } from '../../utils/permissions.ts'
import type { InventoryColumn } from './config/inventoryTableColumns.ts'

export type InventoryProductRow = Record<string, any> & {
  id?: number | string
  name?: string
  // No `sku` on purpose (N10): SKU is a product-detail field (ProductDetailModal,
  // the product row's detail pills). This table was the app's ONLY SKU column,
  // so it was removed rather than kept as a one-off. Barcode stays -- it is the
  // identifier people scan and read off a shelf.
  barcode?: string
  brand?: string
  category?: string
  branch_stock?: Array<Record<string, any>>
  display_quantity?: number | null
  stock_value_usd?: number | null
  stock_value_khr?: number | null
  qty_sold?: number | null
  revenue_usd?: number | null
  revenue_khr?: number | null
  cogs_usd?: number | null
  cogs_khr?: number | null
  profit_usd?: number | null
  store_discount_usd?: number | null
  store_discount_khr?: number | null
  membership_discount_usd?: number | null
  membership_discount_khr?: number | null
}

export type InventoryProductsPayload = {
  items: InventoryProductRow[]
  total: number
  page: number
  pageSize: number
  totalPages: number
}

export function normalizeInventoryProductsResponse(value: unknown, fallbackPage: number, fallbackPageSize: number): InventoryProductsPayload {
  const payload = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const items = Array.isArray(payload.items) ? payload.items as InventoryProductRow[] : []
  const total = Math.max(0, Number(payload.total) || 0)
  const pageSize = Math.max(1, Number(payload.pageSize) || fallbackPageSize)
  const totalPages = Math.max(1, Number(payload.totalPages) || Math.ceil(total / pageSize) || 1)
  const page = Math.min(totalPages, Math.max(1, Number(payload.page) || fallbackPage))
  return { items, total, page, pageSize, totalPages }
}

export function scopedProductQuantity(product: InventoryProductRow, branchFilter: string): number {
  const stock = Array.isArray(product.branch_stock) ? product.branch_stock : []
  if (branchFilter !== 'all') {
    return Number(stock.find((row) => String(row.branch_id) === String(branchFilter))?.quantity || 0)
  }
  if (stock.length) return stock.reduce((sum, row) => sum + (Number(row.quantity) || 0), 0)
  return Number(product.stock_quantity || 0)
}

export function groupInventoryProducts(items: InventoryProductRow[]) {
  const effective = items.map((item) => ({ ...item, cost_price_usd: inventoryCost(item, 'usd'), cost_price_khr: inventoryCost(item, 'khr') }))
  const reviewIds = new Set(items.filter((item) => item.cost_needs_review === true).map((item) => Number(item.id)))
  return buildProductGroups(effective, new Map(effective.map((item) => [Number(item.id), item])), { preserveInputOrder: true })
    .map((group) => ({ ...group, label: group.name, items: group.items as InventoryProductRow[], rows: group.rows.map((row) => ({
      ...row, cost_needs_review: row.__mergedProductIds.some((id) => reviewIds.has(id)),
    })) as InventoryProductRow[] }))
}

export function inventoryMoney(value: unknown): number | null {
  return value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value)
}

type InventoryMetric = 'display_quantity' | 'stock_value_usd' | 'stock_value_khr' | 'qty_sold' | 'revenue_usd' | 'revenue_khr' | 'cogs_usd' | 'cogs_khr' | 'profit_usd'
  | 'store_discount_usd' | 'store_discount_khr' | 'membership_discount_usd' | 'membership_discount_khr'

/** Merge server-scoped real rows, not the canonical display row's inherited lead metrics. */
export function mergedInventoryMetric(product: InventoryProductRow, items: InventoryProductRow[], field: InventoryMetric): number | null {
  const ids = new Set<number>((product.__mergedProductIds || [product.id]).map(Number))
  const byId = new Map(items.map((item) => [Number(item.id), item]))
  let total = 0
  for (const id of ids) {
    const value = inventoryMoney(byId.get(id)?.[field])
    if (value === null) return null
    total += value
  }
  return ids.size ? total : null
}

export function inventoryCost(product: InventoryProductRow, currency: 'usd' | 'khr'): number | null {
  return productCost(product, currency)
}

/** Value uses each real row's branch quantity/cost, never the merged display cost. */
export function scopedProductValue(product: InventoryProductRow, items: InventoryProductRow[], branch: string): number | null {
  const ids = new Set((product.__mergedProductIds || [product.id]).map(Number))
  const members = items.filter((row) => ids.has(Number(row.id)))
  let total = 0
  for (const row of members) {
    const quantity = Math.max(0, scopedProductQuantity(row, branch))
    if (!quantity) continue
    const cost = inventoryCost(row, 'usd')
    if (cost === null) return null
    total += quantity * cost
  }
  return members.length ? total : null
}

// Header weight and the red/green column tints match ProductsListSurface / SalesListSurface.
const HEADER_TONE = {
  none: '',
  red: 'col-highlight-red text-red-600 dark:text-red-400',
  green: 'col-highlight-green text-green-600 dark:text-green-400',
  blue: 'text-blue-600 dark:text-blue-400',
} as const

const PHONE_TONE = {
  none: '',
  red: 'text-red-600 dark:text-red-400',
  green: 'text-green-600 dark:text-green-400',
  blue: 'text-blue-600 dark:text-blue-400',
} as const

const CELL_CLASS: Record<InventoryColumn['key'], string> = {
  barcode: 'px-3 py-1.5 font-mono text-slate-500',
  quantity: 'px-3 py-1.5 text-right font-semibold',
  branches: 'min-w-28 px-3 py-1.5 text-[11px]',
  cost: 'col-highlight-red px-3 py-1.5',
  price: 'col-highlight-green px-3 py-1.5',
  stockValue: 'px-3 py-1.5',
  netSold: 'px-3 py-1.5 text-right tabular-nums',
  revenue: 'px-3 py-1.5',
  cogs: 'px-3 py-1.5',
  profit: 'px-3 py-1.5',
  storeDiscount: 'px-3 py-1.5',
  membershipDiscount: 'px-3 py-1.5',
}

// On a phone these three have fixed places in the card (quantity pill, barcode line, branch lines); every other column is a row of the detail list.
const PHONE_HEAD_KEYS: ReadonlySet<string> = new Set(['barcode', 'quantity', 'branches'])

type Props = InventoryProductsPayload & {
  loading: boolean
  error: string | null
  branchFilter: string
  onPageChange: (page: number) => void
  onPageSizeChange: (pageSize: number) => void
  onOpenDetail: (product: InventoryProductRow) => void
  onOpenInCatalogue: (product: InventoryProductRow) => void
  onAdjust?: (product: InventoryProductRow) => void
  fmtUSD: (value: number) => string
  fmtKHR: (value: number) => string
  serverStats: Record<string, unknown> | null
  statsLoading: boolean
  statsError?: string | null
  t: (key: string) => string | undefined
  /** False while the Inventory page is kept mounted but not shown: the waiting tags are not read then. */
  active?: boolean
  /** The data columns to draw, in order (the page owns the choice because it decides what the request asks for). */
  columns?: InventoryColumn[]
  /** The shared "Columns" button; drawn once above the list so it also works on a phone. */
  columnChooser?: ReactNode
}

export default function InventoryProductsSurface({
  items, total, page, pageSize, loading, error, branchFilter,
  onPageChange, onPageSizeChange, onOpenDetail, onOpenInCatalogue, onAdjust, fmtUSD, fmtKHR,
  columns: chosenColumns, columnChooser, serverStats, statsLoading, statsError, t, active = true,
}: Props) {
  const { user, can } = useApp() as { user: PermissionUser; can: (page: string, action?: string) => boolean }
  const canViewCosts = canViewAcquisitionCosts(user)
  const columns = chosenColumns ?? defaultInventoryColumns({ canViewCosts })
  // A "Keep both" ruling takes the Duplicate tag off the pair (utils/productTwinDismissals.ts), so the groups are rebuilt when the loaded rulings change.
  const twinDismissals = useTwinDismissals()
  const groups = useMemo(() => groupInventoryProducts(items), [items, twinDismissals])
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  // P10-6: the cost float opens for whichever row's cost cell was clicked --
  // against that row's own product id, the same record View details/Adjust target.
  const [costFloatProduct, setCostFloatProduct] = useState<{ id: number | string; name?: string } | null>(null)
  const toggle = (key: string) => setCollapsed((old) => { const next = new Set(old); if (next.has(key)) next.delete(key); else next.add(key); return next })
  const columnCount = columns.length + 1
  const shown = (key: string) => columns.some((column) => column.key === key)
  const metric = (product: InventoryProductRow, field: InventoryMetric) => mergedInventoryMetric(product, items, field)
  const quantity = (product: InventoryProductRow) => metric(product, 'display_quantity') ?? scopedProductQuantity(product, branchFilter)
  // The quantity figure IS the state pill (owner, 15 Nov 2026). Every real product record is its own
  // row (owner, 16 Nov 2026: no folded duplicates), coloured by its own figure against its own
  // thresholds -- both ride on every /products/search row already, and the low-stock settings come
  // from the app context, so this costs no read. Two unmerged twins of 8 and 50 with a threshold of
  // 10 therefore show a low 8 and a healthy 50, exactly what the bell lists. No family rule here.
  const stockQty = (product: InventoryProductRow) => <StockQty qty={quantity(product)} product={product} />
  // "Duplicate" on a row whose record has an unmerged twin in this list (decided by ownRows from the loaded rows).
  const twinTag = (product: InventoryProductRow) => product.__unmergedTwin
    ? <UnmergedTwinTag label={t('product_duplicate_badge') || 'Duplicate'} hint={unmergedTwinHint(t, can('products', 'merge_duplicates'))} />
    : null
  // Money cell shape copied from the Sales list's amount cell: the USD figure
  // is the bold primary line, the KHR equivalent a muted sub-line. `tone`
  // carries the Products page's column convention (cost red, price green,
  // profit blue / yellow on a loss) so the same number means the same thing
  // on every list.
  const money = (usd: unknown, khr?: unknown, tone = 'text-slate-800 dark:text-slate-100') => {
    const u = inventoryMoney(usd), k = inventoryMoney(khr)
    return <span className="block whitespace-nowrap text-right tabular-nums">
      <span className={`block font-semibold ${tone}`}>{u === null ? '—' : fmtUSD(u)}</span>
      {k !== null && k !== 0 ? <span className="block text-[11px] font-normal text-slate-400">{fmtKHR(k)}</span> : null}
    </span>
  }
  // Net sold, Revenue, COGS and Profit are the server's figures, rendered as
  // they come. All FOUR used to disagree with the detail pane opened from this
  // very row -- ProductDetailModal.tsx clamps qty_sold, revenue_usd and
  // cogs_usd with Math.max(0, ...) and derives Profit from the clamped pair,
  // over the SAME row object -- because the Worker's four hand-copied
  // sales-minus-returns joins could emit a negative revenue or COGS, and
  // because the per-product ledger that replaced them subtracted a whole
  // customer return at every branch the sale touched (a sale split across
  // branches reported "Net sold -2" here beside "0" in the pane).
  // cloudflare/src/lib/productSalesLedger.ts now apportions each return over
  // the sale's branch lines -- each column against its own denominator, and
  // units by largest remainder because Net sold below is rendered with no
  // formatting at all -- and makes qty_sold >= 0, revenue_usd >= 0 and
  // cogs_usd >= 0 true by construction. So all four clamps are no-ops and the
  // two surfaces agree cell for cell. That agreement is about the four cells,
  // not about the branch arithmetic behind them: the ledger's own header is
  // where the branch slices are shown to add back up to the unfiltered row,
  // and where the over-refund cases that no scoping rule reaches are named.
  //
  // A negative reaching this line therefore means one thing: the product was
  // genuinely sold below cost. That is real and stays visible (yellow). Do NOT
  // add a floor here -- a wrong negative is a ledger defect to root-cause, and
  // flooring it would hide the next one the way the pane's clamps hid these.
  const profitTone = (value: number | null) => (value !== null && value < 0 ? 'text-yellow-600' : 'text-blue-600 dark:text-blue-400')
  const costTone = 'text-red-700 dark:text-red-400'
  // P10-6: the same money() cell, but clickable -- opens the cost
  // calculation float. Stops propagation so it never also triggers the
  // row's own onOpenDetail.
  const costCell = (product: InventoryProductRow) => canViewCosts ? (
    <button
      type="button"
      className="block w-full cursor-pointer decoration-dotted underline-offset-2 hover:underline focus:outline-none focus-visible:underline"
      title={t('cost_breakdown_title') || 'Calculated cost price'}
      onClick={(event) => { event.stopPropagation(); setCostFloatProduct({ id: product.id as number | string, name: String(product.name || '') }) }}
    >
      {money(inventoryCost(product, 'usd'), inventoryCost(product, 'khr'), costTone)}
      {product.cost_needs_review === true ? <span className="block text-right text-[11px] text-amber-700 dark:text-amber-400">{t('merge_cost_needs_review') || 'Cost needs review'}</span> : null}
    </button>
  ) : <span className="block text-right">—</span>
  const priceTone = 'text-green-700 dark:text-green-400'
  const branchLines = (product: InventoryProductRow) => (product.branch_stock || [])
    .filter((row) => branchFilter === 'all' || String(row.branch_id) === branchFilter)
    .map((row) => <div key={String(row.branch_id)} className="break-words">{row.branch_name || row.branch_id}: <span className="font-semibold">{Number(row.quantity) || 0}</span></div>)
  const mobileActions = (product: InventoryProductRow) => {
    const ids = new Set((product.__mergedProductIds || [product.id]).map(Number))
    const members = items.filter((row) => ids.has(Number(row.id)))
    const buttons = members.map((row) => <div key={String(row.id)} className="flex flex-wrap items-center gap-2">
      {members.length > 1 ? <span className="text-[11px]">#{row.id}</span> : null}
      <button type="button" className="min-h-11 text-primary-600 hover:underline" onClick={() => onOpenDetail(row)}>{t('view_details') || 'View details'}</button>
      {onAdjust ? <button type="button" className="min-h-11 text-primary-600 hover:underline" onClick={() => onAdjust(row)}>{t('adjust_stock') || 'Adjust stock'}</button> : null}
    </div>)
    return <div className="min-w-0" onClick={(event) => event.stopPropagation()}>
      {members.length > 1 ? <details><summary className="min-h-11 cursor-pointer py-2">{t('view_details') || 'View details'} ({members.length})</summary>{buttons}</details> : buttons}
      <button type="button" className="inline-flex min-h-11 items-center gap-1 text-primary-600" onClick={() => onOpenInCatalogue(product)}>{t('products') || 'Products'} <ExternalLink className="h-3.5 w-3.5" /></button>
    </div>
  }
  // Desktop keeps every action in the product cell instead of reserving a
  // sparse Actions column. View details and Adjust target the row's real record.
  const productMenu = (product: InventoryProductRow) => {
    const ids = new Set((product.__mergedProductIds || [product.id]).map(Number))
    const members = items.filter((row) => ids.has(Number(row.id)))
    return <details data-inventory-product-menu="" className="relative shrink-0" onClick={(event) => event.stopPropagation()}>
      <summary className="inline-flex min-h-8 min-w-8 cursor-pointer items-center justify-center rounded-md px-1 text-slate-500 hover:bg-slate-100 hover:text-primary-600 dark:hover:bg-slate-800" aria-label={`${t('actions') || 'Actions'}: ${product.name || t('product') || 'Product'}`}>
        <span aria-hidden="true">⋯</span><span className="sr-only">{t('actions') || 'Actions'}</span>
      </summary>
      <div className="absolute z-10 mt-1 min-w-36 rounded-lg border border-slate-200 bg-white p-1 shadow-lg dark:border-slate-700 dark:bg-slate-900">
        {members.map((row) => <div key={String(row.id)} className="flex flex-col border-b border-slate-100 py-0.5 last:border-0 dark:border-slate-800">
          {members.length > 1 ? <span className="px-2 text-[11px] text-slate-500">#{row.id}</span> : null}
          <button type="button" className="min-h-8 px-2 text-left text-xs text-primary-600 hover:underline" onClick={() => onOpenDetail(row)}>{t('view_details') || 'View details'}</button>
          {onAdjust ? <button type="button" className="min-h-8 px-2 text-left text-xs text-primary-600 hover:underline" onClick={() => onAdjust(row)}>{t('adjust_stock') || 'Adjust stock'}</button> : null}
        </div>)}
        <button type="button" className="inline-flex min-h-8 w-full items-center gap-1 px-2 text-left text-xs text-primary-600 hover:underline" onClick={() => onOpenInCatalogue(product)}>{t('products') || 'Products'} <ExternalLink className="h-3.5 w-3.5" /></button>
      </div>
    </details>
  }
  // Every figure comes through metric(): an absent one (the page was read without it, or is being re-read) is null, drawn as the empty mark, never as 0.
  const columnCell = (key: InventoryColumn['key'], product: InventoryProductRow): ReactNode => {
    switch (key) {
      case 'barcode': return product.barcode || '—'
      case 'quantity': return stockQty(product)
      case 'branches': return branchLines(product)
      case 'cost': return costCell(product)
      case 'price': return money(product.selling_price_usd, product.selling_price_khr, priceTone)
      case 'stockValue': return money(metric(product, 'stock_value_usd'), metric(product, 'stock_value_khr'))
      case 'netSold': return metric(product, 'qty_sold') ?? '—'
      case 'revenue': return money(metric(product, 'revenue_usd'), metric(product, 'revenue_khr'))
      case 'cogs': return money(metric(product, 'cogs_usd'), metric(product, 'cogs_khr'))
      case 'profit': return money(metric(product, 'profit_usd'), null, profitTone(metric(product, 'profit_usd')))
      case 'storeDiscount': return money(metric(product, 'store_discount_usd'), metric(product, 'store_discount_khr'))
      case 'membershipDiscount': return money(metric(product, 'membership_discount_usd'), metric(product, 'membership_discount_khr'))
    }
  }
  const phoneRows = columns.filter((column) => !PHONE_HEAD_KEYS.has(column.key))
  const summaryFields = [['total_products', 'products'], ['in_stock', 'in_stock'], ['low_stock', 'low_stock'], ['out_of_stock', 'out_of_stock'], ['stock_value_usd', 'stock_val']] as const

  const pager = (
    <PaginationControls compact rangeAsPageSize page={page} pageSize={pageSize} totalItems={total} label={t('products') || 'products'} t={t} onPageChange={onPageChange} onPageSizeChange={onPageSizeChange} />
  )
  return (
    <section aria-label={t('products') || 'Products'} className="min-w-0 max-w-full space-y-2">
      {/* ONE read of the open review requests for this table, shared by every row's tag (renders nothing). */}
      <PendingReviewSync active={active} />
      <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-lg border border-slate-200 p-2 text-xs dark:border-slate-700" aria-busy={statsLoading}>
        {summaryFields.map(([field, label]) => <div key={field}>{t(label) || label}: <strong>{statsLoading ? '…' : inventoryMoney(serverStats?.[field]) === null ? '—' : field === 'stock_value_usd' ? fmtUSD(Number(serverStats?.[field])) : Number(serverStats?.[field])}</strong></div>)}
        {columnChooser ? <div className="ml-auto" data-inventory-column-chooser="">{columnChooser}</div> : null}
      </div>
      {statsError ? <p role="alert" className="ui-error-field"><Sentences text={statsError} /></p> : null}
      <div className="flex justify-center"><TopPager>{pager}</TopPager></div>
      <div className="card hidden max-w-full overflow-x-auto md:block">
        <table className="w-full border-collapse text-xs" style={{ minWidth: `${inventoryTableMinWidthRem(columns)}rem` }}>
          {/* Header weight and the red/green column tints match
              ProductsListSurface / SalesListSurface exactly -- this table used
              to be the one dense list with unweighted, uncoloured headers. */}
          <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:bg-slate-800/80 dark:text-slate-400">
            <tr>
              <th className="px-3 py-1.5 text-left">{t('product') || 'Product'}</th>
              {columns.map((column) => <th key={column.key} className={`${HEADER_TONE[column.tone || 'none']} px-3 py-1.5 ${column.align === 'right' ? 'text-right' : 'text-left'}`}>{t(column.label) || column.fallback}</th>)}
            </tr>
          </thead>
          <tbody>
            {loading ? (
              Array.from({ length: 5 }, (_, index) => <tr key={index}><td colSpan={columnCount} className="px-3 py-3"><div className="h-4 animate-pulse rounded bg-slate-200 dark:bg-slate-700" /></td></tr>)
            ) : error ? (
              <tr><td colSpan={columnCount} className="px-3 py-6"><div role="alert" className="ui-error text-center"><Sentences text={error} /></div></td></tr>
            ) : groups.length === 0 ? (
              <tr><td colSpan={columnCount} className="px-3 py-10 text-center text-gray-400">{t('no_data') || 'No data'}</td></tr>
            ) : groups.map((group) => (
              <Fragment key={group.key}>
                {group.items.length > 1 ? (
                  <tr className="border-t border-slate-200 bg-slate-50/80 dark:border-slate-700 dark:bg-slate-800/50">
                    {/* Product names wrap into two lines; the shared rail keeps the remaining text reachable. */}
                    <td colSpan={columnCount} className="px-3 py-1.5 font-semibold text-slate-600 dark:text-slate-300"><button type="button" className="flex min-h-11 w-full items-center gap-1 text-left" aria-expanded={!collapsed.has(group.key)} onClick={() => toggle(group.key)}><span className="shrink-0">{collapsed.has(group.key) ? <ChevronRight className="h-4 w-4" aria-hidden="true" /> : <ChevronDown className="h-4 w-4" aria-hidden="true" />}</span><span className="min-w-0"><ProductNameRail name={String((group.label) ?? '')} /></span><span className="ml-1 shrink-0 font-normal text-slate-400">{group.items.length}</span></button></td>
                  </tr>
                ) : null}
                {!collapsed.has(group.key) && group.rows.map((product) => (
                  <tr key={String(product.id)} className="border-t border-slate-100 hover:bg-blue-50/60 dark:border-slate-800 dark:hover:bg-blue-900/10" onClick={() => { if (product.__mergedProductIds?.length <= 1) onOpenDetail(product) }}>
                    {/* Product names wrap into two lines; the shared rail keeps the remaining text reachable. */}
                    {/* "Waiting for review" tag: in this cell's 12px start gutter, out of the flow; `relative` is on the cell with or without a tag. */}
                    <td className="relative max-w-[18rem] px-3 py-1.5"><PendingReviewTag section="products" entityType="product" ids={product.__mergedProductIds || [product.id]} className="left-px top-1" /><div className="flex min-w-0 items-start gap-1"><div className="min-w-0 flex-1"><div className="flex min-w-0 items-center gap-1 font-medium text-slate-800 dark:text-slate-100"><span className="min-w-0 flex-1"><ProductNameRail name={String((product.name || '—') ?? '')} /></span>{twinTag(product)}</div><div className="truncate text-[10px] text-slate-400">{[product.brand, product.category].filter(Boolean).join(' · ')}</div></div>{productMenu(product)}</div></td>
                    {columns.map((column) => <td key={column.key} className={CELL_CLASS[column.key]}>{columnCell(column.key, product)}</td>)}
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>

      <div className="space-y-2 md:hidden">
        {loading ? Array.from({ length: 4 }, (_, index) => <div key={index} className="card h-20 animate-pulse bg-slate-100 dark:bg-slate-800" />)
          : error ? <div role="alert" className="ui-error text-center"><Sentences text={error} /></div>
            : groups.length === 0 ? <div className="card p-6 text-center text-sm text-gray-400">{t('no_data') || 'No data'}</div>
              : groups.map((group) => <div key={group.key} className="min-w-0 space-y-1">
                {/* Product names wrap into two lines; the shared rail keeps the remaining text reachable. */}
                {group.items.length > 1 ? <button type="button" className="min-h-11 w-full min-w-0 text-left text-sm font-semibold" aria-expanded={!collapsed.has(group.key)} onClick={() => toggle(group.key)}>{collapsed.has(group.key) ? <ChevronRight className="mr-1 inline h-4 w-4" aria-hidden="true" /> : <ChevronDown className="mr-1 inline h-4 w-4" aria-hidden="true" />}<ProductNameRail name={`${group.label} (${group.items.length})`} /></button> : null}
                {!collapsed.has(group.key) && group.rows.map((product) => <div key={String(product.id)} className="card relative min-w-0 p-2 text-sm">
                  <PendingReviewTag section="products" entityType="product" ids={product.__mergedProductIds || [product.id]} className="-left-px top-1" />
                  {/* Product names wrap into two lines; the shared rail keeps the remaining text reachable. */}
                  <div className="flex min-w-0 items-start justify-between gap-2"><span className="min-w-0 font-medium"><ProductNameRail name={String((product.name || '—') ?? '')} /></span>{shown('quantity') ? <strong>{stockQty(product)}</strong> : null}</div>
                  {/* Barcode only -- the SKU half of this line went with the column. */}
                  <p className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] text-slate-500">{shown('barcode') ? <span className="min-w-0 break-all">{product.barcode || '—'}</span> : null}{twinTag(product)}</p>
                  {shown('branches') ? <div className="my-1 text-xs">{branchLines(product)}</div> : null}
                  {/* Same colour language as the desktop columns, so a value
                      does not change meaning when the layout does. */}
                  <dl className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-xs">
                    {phoneRows.map((column) => <Fragment key={column.key}>
                      <dt className={PHONE_TONE[column.tone || 'none']}>{t(column.label) || column.fallback}</dt>
                      <dd className={column.key === 'netSold' ? 'text-right font-semibold tabular-nums' : undefined}>{columnCell(column.key, product)}</dd>
                    </Fragment>)}
                  </dl>
                  {mobileActions(product)}
                </div>)}
              </div>)}
      </div>

      <div className="flex justify-center">
        {pager}
      </div>
      {canViewCosts && costFloatProduct ? (
        <CostCalculationFloat
          productId={costFloatProduct.id}
          productName={costFloatProduct.name}
          onClose={() => setCostFloatProduct(null)}
          fmtUSD={fmtUSD}
          fmtKHR={fmtKHR}
          t={(key, fallback) => t(key) || fallback}
        />
      ) : null}
    </section>
  )
}
