import Sentences from '../../shared/Sentences.tsx'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { supplierDisplay } from '../../../utils/supplierDisplay.ts'
import { createPortal } from 'react-dom'
import X from 'lucide-react/dist/esm/icons/x.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import History from 'lucide-react/dist/esm/icons/history.js'
import TrendingUp from 'lucide-react/dist/esm/icons/trending-up.js'
import Factory from 'lucide-react/dist/esm/icons/factory.js'
import type { LucideIcon } from 'lucide-react'
import { getProductDetailReport, getProductSalesDetail, getProductSupplierPurchases } from '../../../api/productReadTransport.ts'
import { getBranches } from '../../../api/branchTransport.ts'
import { fmtDate, fmtDateTime24 } from '../../../utils/formatters'
import { batchDisplayLabel } from '../../../utils/batchLabel.ts'
import { useApp } from '../../../AppContext'
import { canViewAcquisitionCosts } from '../../../utils/acquisitionCostAccess.ts'
import { canViewSupplier } from '../../../utils/supplierAccess.ts'
import type { PermissionUser } from '../../../utils/permissions.ts'
import { branchPickIds, useProductBranchChoice } from '../../../utils/productBranchChoice.ts'
import AttributeSupplierModal from './AttributeSupplierModal.tsx'
import { readBranchOptions, StockRecordsList, useStockRecords } from './ProductDetailStockRecords.tsx'
import BranchPick, { type BranchOption } from '../../shared/BranchPick.tsx'
import EntityLink from '../../shared/EntityLink.tsx'
import { saleLinkTarget } from '../../sales/salesFocus.ts'
import ChipRail, { RailChip } from '../../shared/kit/ChipRail.tsx'

// D3 (Part 422; reworked Part 563): the detail page's report sections -- Stock
// records (stock movements with the running balance, plus the product's own
// edits), sales breakdown (per day / per month), and the Suppliers section
// (every distinct supplier with totals). All read-only: /products/:id/detail-report
// (one round trip for batches+suppliers+sales) and the D1 /stock-ledger scoped to
// this product, so the numbers here can never disagree with the Products-page
// ledger.
//
// They are colored summary chips -- one per section, in the detail sheet's one
// links row after its Received dates chip (UI-DETAIL 2.3) -- that open a
// click-to-view FLOAT on top of the detail sheet. A failed read shows its error
// inline and each float has an honest loading / empty / populated state.
//
// The spec's movement-table Batch column: migration 0084 records the lot on
// every movement where ONE lot is truthfully known (writers stamp
// movements.batch_id); rows spread across several lots, over legacy aggregate
// stock, or written before 0084 stay blank-honest.

type Translate = (key: string) => string | undefined

type LotRow = {
  id: number
  lot_code: string | null
  batch_number: number | null
  received_at: string | null
  expiry_date: string | null
  supplier_id: number | null
  supplier_name: string | null
  total_qty: number | null
}

type SupplierRow = {
  supplier_key: string
  supplier_name: string | null
  lot_count: number
  current_qty: number
  lots_with_cost: number
  lots_without_cost: number
  first_received_at: string | null
  last_received_at: string | null
}

type BreakdownRow = { period: string; qty: number; revenue_usd: number; sale_count: number }

type DetailReport = {
  batches?: LotRow[]
  /** Every received date of the product, with or without stock; a server from before the branch choice sends none. */
  batch_total?: number
  suppliers?: SupplierRow[]
  sales?: { by_day?: BreakdownRow[]; by_month?: BreakdownRow[] }
}

// Drill-down rows: the individual sales in a period, and the lots one supplier
// delivered for this product (fetched on demand when a summary row is opened).
type SaleDetailRow = { id: number; receipt_number: string | null; created_at: string; customer_name: string | null; qty: number; revenue_usd: number }
type PurchaseRow = { id: number; lot_code: string | null; batch_number: number | null; received_at: string | null; expiry_date: string | null; unit_cost_usd: number | null; supplier_name: string | null; total_qty: number | null }
// Per-key drill cache: an array once loaded, or a loading/error sentinel.
type DrillCache<T> = Record<string, T[] | 'loading' | 'error'>

// Which float is open. `null` = none; the parent detail sheet stays interactive
// behind it (the float is a separate z-[60] overlay above the z-50 sheet).
type OpenSection = 'movements' | 'sales' | 'suppliers' | null

// Per-section chip styling. Colors mirror shared/SectionCard's
// SECTION_KIND_COLORS (stock=orange, sales=red, suppliers=purple) so the
// section-kind color still carries meaning. Tailwind needs literal class
// strings, so each kind lists its own.
// The same chip shape as the detail sheet's LINK_CHIP (Received dates).
const LINK_CHIP = 'inline-flex h-8 max-w-full items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-xs transition-colors'

const SECTION_PILL: Record<Exclude<OpenSection, null>, { icon: LucideIcon; pill: string; accent: string }> = {
  movements: {
    icon: History,
    pill: 'bg-orange-50/70 text-orange-700 hover:bg-orange-50 dark:bg-orange-950/20 dark:text-orange-200 dark:hover:bg-orange-950/30',
    accent: 'text-orange-500/80 dark:text-orange-300/70',
  },
  sales: {
    icon: TrendingUp,
    pill: 'bg-red-50/70 text-red-700 hover:bg-red-50 dark:bg-red-950/20 dark:text-red-200 dark:hover:bg-red-950/30',
    accent: 'text-red-500/80 dark:text-red-300/70',
  },
  suppliers: {
    icon: Factory,
    pill: 'bg-purple-50/70 text-purple-700 hover:bg-purple-50 dark:bg-purple-950/20 dark:text-purple-200 dark:hover:bg-purple-950/30',
    accent: 'text-purple-500/80 dark:text-purple-300/70',
  },
}

export default function ProductDetailReport({ productId, barcode, t, fmtUSD, fmtKHR, leadingPills, history = true, audit = false, createdAt = null, onBatchTotal, onLeave, canViewCosts: costsAllowed }: {
  /** Called before a link leaves for another page: the details window closes. */
  onLeave?: () => void
  productId: number
  // The sheet's own links (Received dates), rendered first in this
  // component's chip row so the whole links row is one wrapping line.
  leadingPills?: ReactNode
  // Shown in each float's compact title so you can see WHICH product's changes
  // you are looking at (user ask: "the title ... also have barcode").
  barcode?: string
  t: Translate
  fmtUSD: (value: unknown) => string
  fmtKHR?: (value: unknown) => string
  /** Products history: the report, the stock movements, sales and suppliers. */
  history?: boolean
  /** The audit right at its full tier: the product's edits in Stock records. */
  audit?: boolean
  createdAt?: string | null
  /** The product's received dates at every branch, once known. */
  onBatchTotal?: (count: number) => void
  /** The caller's own narrowing of the cost right. */
  canViewCosts?: boolean
}) {
  // Supplier attribution (item 3) is a product edit; notify surfaces the result.
  const { can, notify, navigateTo: goToPage, user } = useApp() as { user: PermissionUser; can: (section: string, action: string) => boolean; notify: (message: unknown, type?: string) => void; navigateTo?: (page: string, anchor?: string) => void }
  const canViewCosts = canViewAcquisitionCosts(user) && costsAllowed !== false
  // A link must not leave this window or the details over the page it opens.
  const navigateTo = goToPage ? (page: string, anchor?: string) => { setOpenSection(null); onLeave?.(); goToPage(page, anchor) } : undefined
  const canAttributeSupplier = history && can('products', 'edit')
  const [attributeOpen, setAttributeOpen] = useState(false)
  // Bumped after a backfill to re-pull the detail report so the Suppliers/
  // Batches numbers reflect the new attribution without a full remount.
  const [reportReloadKey, setReportReloadKey] = useState(0)
  const [report, setReport] = useState<DetailReport | null>(null)
  const [salesMode, setSalesMode] = useState<'by_day' | 'by_month'>('by_day')
  const [loadError, setLoadError] = useState('')
  const [openSection, setOpenSection] = useState<OpenSection>(null)
  // Sales / supplier rows expand IN PLACE to their deeper detail (user ask):
  // a sales row -> the individual sales in that period; a supplier row -> the
  // lots that supplier delivered for this product. Each fetches on first open
  // and caches by key so re-opening is instant.
  const [openSalesKey, setOpenSalesKey] = useState<string | null>(null)
  const [salesDrill, setSalesDrill] = useState<DrillCache<SaleDetailRow>>({})
  const [openSupplierKey, setOpenSupplierKey] = useState<string | null>(null)
  const [supplierDrill, setSupplierDrill] = useState<DrillCache<PurchaseRow>>({})
  const [branches, setBranches] = useState<BranchOption[]>([])
  // Only a server that answers batch_total reads `branchIds`; an older one would answer for every branch under a chosen one.
  const [serverBranches, setServerBranches] = useState(false)
  const [branchChoice, setBranchChoice] = useProductBranchChoice(productId)
  const chosen = serverBranches ? branchPickIds(branchChoice, branches.map((branch) => branch.id)) : []
  const branchIds = chosen.join(',')
  const records = useStockRecords({ productId, history, audit, open: openSection === 'movements', branchIds, createdAt, reloadKey: reportReloadKey })

  const toggleSalesRow = (period: string) => {
    const apiMode = salesMode === 'by_month' ? 'month' : 'day'
    const key = `${branchIds}|${apiMode}:${period}`
    if (openSalesKey === key) { setOpenSalesKey(null); return }
    setOpenSalesKey(key)
    if (salesDrill[key]) return
    setSalesDrill((prev) => ({ ...prev, [key]: 'loading' }))
    getProductSalesDetail(productId, period, apiMode, branchIds)
      .then((res) => {
        const rows = (res as { sales?: SaleDetailRow[] })?.sales
        setSalesDrill((prev) => ({ ...prev, [key]: Array.isArray(rows) ? rows : [] }))
      })
      .catch(() => setSalesDrill((prev) => ({ ...prev, [key]: 'error' })))
  }

  const toggleSupplierRow = (supplierKey: string) => {
    const key = `${branchIds}|${supplierKey}`
    if (openSupplierKey === key) { setOpenSupplierKey(null); return }
    setOpenSupplierKey(key)
    if (supplierDrill[key]) return
    setSupplierDrill((prev) => ({ ...prev, [key]: 'loading' }))
    getProductSupplierPurchases(productId, supplierKey, branchIds)
      .then((res) => {
        const rows = (res as { purchases?: PurchaseRow[] })?.purchases
        setSupplierDrill((prev) => ({ ...prev, [key]: Array.isArray(rows) ? rows : [] }))
      })
      .catch(() => setSupplierDrill((prev) => ({ ...prev, [key]: 'error' })))
  }

  const tr = (key: string, fallback = ''): string => {
    const value = t(key)
    return value && value !== key ? value : fallback
  }

  useEffect(() => {
    if (!history) return undefined
    let cancelled = false
    Promise.resolve()
      .then(() => getBranches())
      .then((answer) => { if (!cancelled) setBranches(readBranchOptions(answer)) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [history])

  useEffect(() => {
    setReport(null)
    setLoadError('')
    if (!history) return undefined
    let cancelled = false
    getProductDetailReport(productId, branchIds ? { branchIds } : {})
      .then((response) => {
        if (cancelled) return
        const next = (response || {}) as DetailReport
        setReport(next)
        if (next.batch_total !== undefined) setServerBranches(true)
        // The chip counts the product's dates at every branch, whatever is chosen.
        if (!branchIds) {
          const count = next.batch_total ?? next.batches?.length
          if (count !== undefined) onBatchTotal?.(Number(count) || 0)
        }
      })
      .catch((error) => { if (!cancelled) setLoadError(error instanceof Error ? error.message : String(error)) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productId, history, reportReloadKey, branchIds])

  const salesRows = useMemo(() => {
    const rows = salesMode === 'by_day' ? report?.sales?.by_day : report?.sales?.by_month
    return Array.isArray(rows) ? rows.slice(0, 31) : []
  }, [report, salesMode])

  // Summary counts shown on each pill (like the Received dates "(N)"). Sales counts
  // the transactions this product appeared in, summed over the day breakdown
  // (the same rows the daily float shows), so the number matches what opens.
  const suppliersCount = report?.suppliers?.length || 0
  const salesTxCount = useMemo(
    () => (report?.sales?.by_day || []).reduce((sum, row) => sum + Number(row.sale_count || 0), 0),
    [report],
  )

  const reportLoading = report === null

  // One chip. `count` is shown in parens when > 0 (matching Received dates);
  // `loading` swaps it for a subtle "..." so an unfetched section doesn't read
  // as an empty one. Called, never mounted as <Pill>: declared in here it would be a new component on every redraw, which
  // rebuilds the buttons and loses a tap that is under way.
  const pill = ({ section, label, count, loading }: {
    section: Exclude<OpenSection, null>
    label: string
    count: number
    loading: boolean
  }) => {
    const meta = SECTION_PILL[section]
    const Icon = meta.icon
    return (
      <button
        type="button"
        data-product-report-chip={section}
        onClick={() => setOpenSection(section)}
        className={`${LINK_CHIP} ${meta.pill}`}
      >
        <Icon className="h-3.5 w-3.5 shrink-0" />
        {/* leading-relaxed: Khmer subscripts clip in a Latin line box. */}
        <span className="detail-scroll-text min-w-0 leading-relaxed">{label}</span>
        {loading ? (
          <span className={meta.accent}>...</span>
        ) : count > 0 ? (
          <span className={meta.accent}>({count})</span>
        ) : null}
      </button>
    )
  }

  const branchPick = serverBranches ? <BranchPick branches={branches} value={branchChoice} onChange={setBranchChoice} t={t} /> : null

  const salesBody: ReactNode = (
    <div>
      {/* The branch choice shares the Daily / Monthly row. */}
      <div className="mb-1.5 flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <ChipRail label={tr('sales', 'Sales')}>
            <RailChip selected={salesMode === 'by_day'} onClick={() => setSalesMode('by_day')}>{tr('daily', 'Daily')}</RailChip>
            <RailChip selected={salesMode === 'by_month'} onClick={() => setSalesMode('by_month')}>{tr('monthly', 'Monthly')}</RailChip>
          </ChipRail>
        </div>
        {branchPick}
      </div>
      <div className="space-y-1">
        {salesRows.map((row) => {
          const apiMode = salesMode === 'by_month' ? 'month' : 'day'
          const key = `${branchIds}|${apiMode}:${row.period}`
          const open = openSalesKey === key
          const drill = salesDrill[key]
          return (
            <div key={row.period}>
              {/* Click a period row to open the individual sales it aggregates. */}
              <button type="button" onClick={() => toggleSalesRow(row.period)} className="flex w-full items-center justify-between gap-2 rounded-lg bg-gray-50 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-gray-100 dark:bg-gray-800/60 dark:hover:bg-gray-800">
                <span className="text-gray-500">{salesMode === 'by_day' ? fmtDate(row.period) : row.period}</span>
                <span className="flex items-center gap-2">
                  <span className="tabular-nums font-semibold text-gray-700 dark:text-gray-200">×{row.qty}</span>
                  <span className="tabular-nums text-gray-500">{fmtUSD(row.revenue_usd)}</span>
                  <ChevronDown className={`h-3 w-3 shrink-0 text-gray-300 transition-transform ${open ? 'rotate-180' : ''}`} />
                </span>
              </button>
              {open ? (
                <div className="mt-0.5 space-y-0.5 rounded-lg bg-gray-100/70 px-2 py-1.5 text-[11px] dark:bg-gray-800/40">
                  {drill === 'loading' || drill === undefined ? (
                    <p className="py-1 text-center text-gray-400">{tr('loading', 'Loading')}...</p>
                  ) : drill === 'error' ? (
                    <p role="alert" className="ui-error-field text-center">{tr('load_failed', 'Not loaded')}</p>
                  ) : !drill.length ? (
                    <p className="py-1 text-center text-gray-400">{tr('no_data_found', 'No data found')}</p>
                  ) : drill.map((sale) => (
                    <div key={sale.id} className="flex items-center justify-between gap-2">
                      <EntityLink page="sales" anchor="hub:sales:sales" {...saleLinkTarget(sale.id, sale.receipt_number)} navigate={navigateTo} className="detail-scroll-text min-w-0 flex-1 font-mono text-gray-500" title={tr('open_sale', 'Open sale')}>
                        {sale.receipt_number || `#${sale.id}`}
                      </EntityLink>
                      {sale.customer_name ? <EntityLink page="contacts" anchor="hub:contacts:customers" search={sale.customer_name} navigate={navigateTo} className="detail-scroll-text min-w-0 max-w-[8rem] text-gray-400" title={tr('open_customer', 'Open customer')}>{sale.customer_name}</EntityLink> : null}
                      <span className="shrink-0 whitespace-nowrap text-gray-400">{fmtDateTime24(sale.created_at)}</span>
                      <span className="shrink-0 tabular-nums font-semibold text-gray-700 dark:text-gray-200">×{sale.qty}</span>
                      <span className="shrink-0 tabular-nums text-gray-500">{fmtUSD(sale.revenue_usd)}</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          )
        })}
        {report && !salesRows.length ? <p className="py-2 text-center text-xs text-gray-400">{tr('no_data_found', 'No data found')}</p> : null}
        {!report ? <p className="py-2 text-center text-xs text-gray-400">{tr('loading', 'Loading')}...</p> : null}
      </div>
    </div>
  )

  // Lots this product carries that were never linked to a supplier
  // (supplier_id NULL) -- both blank lots and name-only lots that matched no
  // supplier at receive time. These are what the backfill (item 3) attributes.
  const unattributedLots = useMemo(
    () => (report?.batches || []).filter((lot) => lot.supplier_id == null),
    [report],
  )

  const suppliersBody: ReactNode = (
    <div className="space-y-1">
      {canAttributeSupplier && unattributedLots.length > 0 ? (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
          <span className="min-w-0">
            {unattributedLots.length} {tr('lots_without_supplier_lc', 'received date(s) have no supplier')}
          </span>
          <button
            type="button"
            onClick={() => setAttributeOpen(true)}
            className="shrink-0 rounded-md bg-amber-600 px-2 py-1 font-semibold text-white transition-colors hover:bg-amber-700"
          >
            {tr('attribute_supplier', 'Attribute supplier')}
          </button>
        </div>
      ) : null}
      {(report?.suppliers || []).map((supplier) => {
        const open = openSupplierKey === `${branchIds}|${supplier.supplier_key}`
        const drill = supplierDrill[`${branchIds}|${supplier.supplier_key}`]
        return (
          <div key={supplier.supplier_key}>
            {/* Click a supplier to open the lots it delivered for THIS product. */}
            <div className="w-full rounded-lg bg-gray-50 px-2.5 py-1.5 text-left text-xs dark:bg-gray-800/60">
              <div className="flex items-center justify-between gap-2">
                {supplier.supplier_name ? (
                  <EntityLink page="contacts" anchor="hub:contacts:suppliers" search={supplier.supplier_name} navigate={navigateTo} className="detail-scroll-text min-w-0 flex-1 font-semibold text-gray-700 dark:text-gray-200" title={tr('open_supplier', 'Open supplier')}>
                    {supplier.supplier_name}
                  </EntityLink>
                ) : (
                  <span className="detail-scroll-text min-w-0 flex-1 font-semibold text-gray-400">{supplierDisplay(supplier.supplier_name, tr)}</span>
                )}
                <button type="button" onClick={() => toggleSupplierRow(supplier.supplier_key)} aria-expanded={open} className="flex shrink-0 items-center gap-2 rounded px-1 py-0.5 hover:bg-gray-100 dark:hover:bg-gray-700">
                  <span className="tabular-nums text-gray-500">{supplier.lot_count} {tr('batches', 'Received dates').toLowerCase()} · {supplier.current_qty}</span>
                  <ChevronDown className={`h-3 w-3 shrink-0 text-gray-300 transition-transform ${open ? 'rotate-180' : ''}`} />
                </button>
              </div>
              <button type="button" onClick={() => toggleSupplierRow(supplier.supplier_key)} className="mt-0.5 flex w-full items-center justify-between text-left text-[11px] text-gray-400 hover:text-gray-600 dark:hover:text-gray-200">
                <span>{supplier.first_received_at ? fmtDate(supplier.first_received_at) : '--'} → {supplier.last_received_at ? fmtDate(supplier.last_received_at) : '--'}</span>
                {canViewCosts && supplier.lots_without_cost > 0 ? <span>{supplier.lots_without_cost} {tr('lots_without_cost', 'without cost')}</span> : null}
              </button>
            </div>
            {open ? (
              <div className="mt-0.5 space-y-0.5 rounded-lg bg-gray-100/70 px-2 py-1.5 text-[11px] dark:bg-gray-800/40">
                {drill === 'loading' || drill === undefined ? (
                  <p className="py-1 text-center text-gray-400">{tr('loading', 'Loading')}...</p>
                ) : drill === 'error' ? (
                  <p role="alert" className="ui-error-field text-center">{tr('load_failed', 'Not loaded')}</p>
                ) : !drill.length ? (
                  <p className="py-1 text-center text-gray-400">{tr('no_data_found', 'No data found')}</p>
                ) : drill.map((lot) => (
                  <div key={lot.id} className="flex items-center justify-between gap-2">
                    <span className="detail-scroll-text min-w-0 flex-1 text-gray-500">{batchDisplayLabel({ id: lot.id, lot_code: lot.lot_code, received_at: lot.received_at }, tr('batch', 'Received date'))}</span>
                    {lot.supplier_name ? <EntityLink page="contacts" anchor="hub:contacts:suppliers" search={lot.supplier_name} navigate={navigateTo} className="detail-scroll-text max-w-[8rem] text-gray-400" title={tr('open_supplier', 'Open supplier')}>{lot.supplier_name}</EntityLink> : <span className="detail-scroll-text max-w-[8rem] text-gray-400">{supplierDisplay(lot.supplier_name, tr)}</span>}
                    <span className="shrink-0 whitespace-nowrap text-gray-400">{lot.received_at ? fmtDate(lot.received_at) : '--'}</span>
                    <span className="shrink-0 tabular-nums font-semibold text-gray-700 dark:text-gray-200">{lot.total_qty == null ? '--' : '×' + lot.total_qty}</span>
                    {canViewCosts ? <span className="shrink-0 tabular-nums text-gray-500">{lot.unit_cost_usd != null ? fmtUSD(lot.unit_cost_usd) : '--'}</span> : null}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        )
      })}
      {report && !report.suppliers?.length ? <p className="py-2 text-center text-xs text-gray-400">{tr('no_data_found', 'No data found')}</p> : null}
      {!report ? <p className="py-2 text-center text-xs text-gray-400">{tr('loading', 'Loading')}...</p> : null}
    </div>
  )

  const stockRecordsLabel = tr('stock_records', 'Stock records')
  const floats: Record<Exclude<OpenSection, null>, { title: string; count: number; countText?: string; body: ReactNode; pick: ReactNode }> = {
    movements: { title: stockRecordsLabel, count: records.count, countText: records.countLabel, pick: branchPick, body: <StockRecordsList data={records} onLeave={() => { setOpenSection(null); onLeave?.() }} t={t} fmtUSD={fmtUSD} fmtKHR={fmtKHR} canViewCosts={canViewCosts} /> },
    sales: { title: tr('sales', 'Sales'), count: salesTxCount, pick: null, body: salesBody },
    suppliers: { title: tr('suppliers', 'Suppliers'), count: suppliersCount, pick: branchPick, body: suppliersBody },
  }
  const active = openSection ? floats[openSection] : null
  const error = loadError || (openSection === 'movements' ? '' : records.error)

  return (
    <div className="flex flex-wrap gap-1.5">
      {leadingPills}
      {history || audit ? pill({ section: 'movements', label: stockRecordsLabel, count: history ? records.total : 0, loading: history && records.movements === null }) : null}
      {history ? pill({ section: 'sales', label: tr('sales', 'Sales'), count: salesTxCount, loading: reportLoading }) : null}
      {history && canViewSupplier(user) ? pill({ section: 'suppliers', label: tr('suppliers', 'Suppliers'), count: suppliersCount, loading: reportLoading }) : null}
      {error ? <p role="alert" className="ui-error basis-full"><Sentences text={error} /></p> : null}

      {active && typeof document !== 'undefined' ? createPortal((
        <div
          className="modal-viewport-safe window-close-room fixed inset-0 z-[1070] flex items-end justify-center bg-black/50 p-0 sm:items-center sm:p-4"
          onClick={() => setOpenSection(null)}
        >
          <div
            role="dialog"
            aria-label={active.title}
            className="modal-panel-safe window-close-above flex w-full flex-col rounded-t-2xl bg-white shadow-2xl sm:max-w-lg sm:rounded-2xl dark:bg-gray-800 pb-[env(safe-area-inset-bottom)] sm:pb-0"
            onClick={(event) => event.stopPropagation()}
          >
            {/* Compact title bar (user ask): smaller title on its own line with
                the product barcode beneath it for context, tighter padding than
                the old p-4 so the header stops eating the pane. */}
            <div className="flex items-center justify-between gap-2 border-b border-gray-200 px-3 py-1.5 dark:border-gray-700">
              <div className="min-w-0 flex-1">
                <p className="detail-scroll-text text-xs font-semibold leading-relaxed text-gray-900 dark:text-white">
                  {active.title}
                  {active.count > 0 ? <span className="ml-1 font-normal text-gray-400">({active.countText ?? active.count})</span> : null}
                </p>
                {barcode ? <p className="detail-scroll-text font-mono text-[10px] leading-tight text-gray-400">{barcode}</p> : null}
              </div>
              {active.pick}
              <button
                type="button"
                onClick={() => setOpenSection(null)}
                aria-label={tr('close', 'Close')}
                className="window-close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {/* The header X is the single close affordance -- the old
                full-width footer "Close" button was a duplicate (user ask). */}
            <div className="min-h-0 flex-1 overflow-auto p-3">{active.body}</div>
          </div>
        </div>
      ), document.body) : null}

      {attributeOpen ? (
        <AttributeSupplierModal
          productId={productId}
          lots={unattributedLots.map((lot) => ({
            id: lot.id,
            lot_code: lot.lot_code,
            batch_number: lot.batch_number,
            received_at: lot.received_at,
            supplier_name: lot.supplier_name,
          }))}
          tr={tr}
          notify={notify}
          onClose={() => setAttributeOpen(false)}
          onDone={() => setReportReloadKey((key) => key + 1)}
        />
      ) : null}
    </div>
  )
}
