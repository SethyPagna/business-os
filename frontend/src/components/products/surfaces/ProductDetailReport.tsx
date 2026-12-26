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
import { getProductDetailReport, getStockLedger, getProductSalesDetail, getProductSupplierPurchases } from '../../../api/productReadTransport.ts'
import { movementColorClass, translateMovementRowType } from '../../inventory/movementGroups.ts'
import { fmtDate, fmtDateTime24 } from '../../../utils/formatters'
import { batchDisplayLabel } from '../../../utils/batchLabel.ts'
// N13: this report's movement rows come from the same /stock-ledger kernel the
// Stock Change ledger reads, so "Source" names the same record the ledger
// does. It printed "Sale #742" -- the raw sales.id, which identifies nothing
// to a person and is not the receipt they would search for.
import { formatHistoryReference, historyReference } from '../../../utils/historyRowModel.ts'
import { isStockSetMovement, revertsMovementId } from '../../../utils/stockMovementDetail.ts'
import { useApp } from '../../../AppContext'
import { canViewAcquisitionCosts } from '../../../utils/acquisitionCostAccess.ts'
import { canViewSupplier } from '../../../utils/supplierAccess.ts'
import type { PermissionUser } from '../../../utils/permissions.ts'
import AttributeSupplierModal from './AttributeSupplierModal.tsx'
import EntityLink from '../../shared/EntityLink.tsx'
import { saleLinkTarget } from '../../sales/salesFocus.ts'
import ChipRail, { RailChip } from '../../shared/kit/ChipRail.tsx'

// D3 (Part 422; reworked Part 563): the detail page's report sections, per
// the user's Aug-28 spec -- movement history WITH the running balance, sales
// breakdown (per day / per month), and the Suppliers section (every distinct
// supplier with totals). All read-only: /products/:id/detail-report (one round
// trip for batches+suppliers+sales) and the D1 /stock-ledger scoped to this
// product for movements, so the numbers here can never disagree with the
// Products-page ledger.
//
// Part-563 change (user ask): these three are no longer folded expand-in-place
// SectionCards. They are colored summary chips -- one per section, in the
// detail sheet's one links row after its Received dates and Records chips
// (UI-DETAIL 2.3) -- that open a click-to-view FLOAT (a modal on top of the
// detail sheet) rather than expanding inline. The Part-563 ask
// also reported these sections "showing nothing" -- the old code swallowed a
// failed report/ledger fetch into a silent empty/Loading state; this version
// surfaces the actual error inline (loadError banner) and gives each float an
// honest loading / empty / populated state so a real failure is diagnosable
// instead of looking like "no data".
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
  suppliers?: SupplierRow[]
  sales?: { by_day?: BreakdownRow[]; by_month?: BreakdownRow[] }
}

type LedgerRow = {
  id: number
  movement_type: string
  signed_quantity: number
  reason: string | null
  created_at: string
  before_qty: number
  after_qty: number
  reference_id?: number | string | null
  // REVERT-SET: the ledger's own links (Worker stockLedgerQuery.ts) -- the row
  // a Revert reverts, the Revert that reverted this row, and whether it is
  // reverted now -- so this float shows both ends like Stock Changes does.
  reverts_movement_id?: number | null
  reverted_by_movement_id?: number | null
  reverted_now?: number | null
  // N13: resolved server-side (cloudflare/src/lib/movementReference.ts).
  reference_kind?: 'sale' | 'return' | null
  reference_label?: string | null
  batch_id?: number | null
  batch_lot_code?: string | null
  batch_received_at?: string | null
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
// The same chip shape as the detail sheet's LINK_CHIP (Received dates, Records).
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

export default function ProductDetailReport({ productId, barcode, t, fmtUSD, leadingPills }: {
  productId: number
  // The sheet's own links (Received dates, Records), rendered first in this
  // component's chip row so the whole links row is one wrapping line.
  leadingPills?: ReactNode
  // Shown in each float's compact title so you can see WHICH product's changes
  // you are looking at (user ask: "the title ... also have barcode").
  barcode?: string
  t: Translate
  fmtUSD: (value: unknown) => string
}) {
  // Supplier attribution (item 3) is a product edit; notify surfaces the result.
  const { can, notify, navigateTo, user } = useApp() as { user: PermissionUser; can: (section: string, action: string) => boolean; notify: (message: unknown, type?: string) => void; navigateTo?: (page: string, anchor?: string) => void }
  const canViewCosts = canViewAcquisitionCosts(user)
  const canAttributeSupplier = can('products', 'edit')
  const [attributeOpen, setAttributeOpen] = useState(false)
  // Bumped after a backfill to re-pull the detail report so the Suppliers/
  // Batches numbers reflect the new attribution without a full remount.
  const [reportReloadKey, setReportReloadKey] = useState(0)
  const [report, setReport] = useState<DetailReport | null>(null)
  const [movements, setMovements] = useState<LedgerRow[] | null>(null)
  const [movementsTotal, setMovementsTotal] = useState(0)
  const [salesMode, setSalesMode] = useState<'by_day' | 'by_month'>('by_day')
  const [loadError, setLoadError] = useState('')
  const [openSection, setOpenSection] = useState<OpenSection>(null)
  // Which stock-change row is expanded to its full name/value detail in place
  // (user ask: rows are too spread out; click to open the change's detail --
  // the source movement + its reference -- as compact label/value pairs).
  const [openMovementId, setOpenMovementId] = useState<number | null>(null)
  // Sales / supplier rows expand IN PLACE to their deeper detail (user ask):
  // a sales row -> the individual sales in that period; a supplier row -> the
  // lots that supplier delivered for this product. Each fetches on first open
  // and caches by key so re-opening is instant.
  const [openSalesKey, setOpenSalesKey] = useState<string | null>(null)
  const [salesDrill, setSalesDrill] = useState<DrillCache<SaleDetailRow>>({})
  const [openSupplierKey, setOpenSupplierKey] = useState<string | null>(null)
  const [supplierDrill, setSupplierDrill] = useState<DrillCache<PurchaseRow>>({})

  const toggleSalesRow = (period: string) => {
    const apiMode = salesMode === 'by_month' ? 'month' : 'day'
    const key = `${apiMode}:${period}`
    if (openSalesKey === key) { setOpenSalesKey(null); return }
    setOpenSalesKey(key)
    if (salesDrill[key]) return
    setSalesDrill((prev) => ({ ...prev, [key]: 'loading' }))
    getProductSalesDetail(productId, period, apiMode)
      .then((res) => {
        const rows = (res as { sales?: SaleDetailRow[] })?.sales
        setSalesDrill((prev) => ({ ...prev, [key]: Array.isArray(rows) ? rows : [] }))
      })
      .catch(() => setSalesDrill((prev) => ({ ...prev, [key]: 'error' })))
  }

  const toggleSupplierRow = (supplierKey: string) => {
    if (openSupplierKey === supplierKey) { setOpenSupplierKey(null); return }
    setOpenSupplierKey(supplierKey)
    if (supplierDrill[supplierKey]) return
    setSupplierDrill((prev) => ({ ...prev, [supplierKey]: 'loading' }))
    getProductSupplierPurchases(productId, supplierKey)
      .then((res) => {
        const rows = (res as { purchases?: PurchaseRow[] })?.purchases
        setSupplierDrill((prev) => ({ ...prev, [supplierKey]: Array.isArray(rows) ? rows : [] }))
      })
      .catch(() => setSupplierDrill((prev) => ({ ...prev, [supplierKey]: 'error' })))
  }

  const tr = (key: string, fallback = ''): string => {
    const value = t(key)
    return value && value !== key ? value : fallback
  }

  useEffect(() => {
    let cancelled = false
    setReport(null)
    setMovements(null)
    setMovementsTotal(0)
    setLoadError('')
    getProductDetailReport(productId)
      .then((response) => { if (!cancelled) setReport((response || {}) as DetailReport) })
      .catch((error) => { if (!cancelled) setLoadError(error instanceof Error ? error.message : String(error)) })
    getStockLedger({ productId, page: 1, pageSize: 30 })
      .then((response) => {
        if (cancelled) return
        const payload = response as { items?: LedgerRow[]; total?: number }
        const rows = payload?.items
        setMovements(Array.isArray(rows) ? rows : [])
        setMovementsTotal(Number(payload?.total || (Array.isArray(rows) ? rows.length : 0)))
      })
      .catch((error) => {
        if (cancelled) return
        setMovements([])
        // Movements have their own transport (not the report round trip), so a
        // ledger-only failure still gets surfaced instead of reading as "no
        // stock changes." Functional updater keeps whichever error landed
        // first (report vs ledger) rather than reading a stale closure value.
        setLoadError((prev) => prev || (error instanceof Error ? error.message : String(error)))
      })
    return () => { cancelled = true }
  }, [productId, reportReloadKey])

  const salesRows = useMemo(() => {
    const rows = salesMode === 'by_day' ? report?.sales?.by_day : report?.sales?.by_month
    return Array.isArray(rows) ? rows.slice(0, 31) : []
  }, [report, salesMode])

  // Summary counts shown on each pill (like the Batches "(N)"). Sales counts
  // the transactions this product appeared in, summed over the day breakdown
  // (the same rows the daily float shows), so the number matches what opens.
  const suppliersCount = report?.suppliers?.length || 0
  const salesTxCount = useMemo(
    () => (report?.sales?.by_day || []).reduce((sum, row) => sum + Number(row.sale_count || 0), 0),
    [report],
  )

  const signed = (row: LedgerRow): string => `${row.signed_quantity > 0 ? '+' : row.signed_quantity < 0 ? '−' : ''}${Math.abs(row.signed_quantity)}`

  // The FULL movement history is reachable from this detail (user, Aug 31:
  // "make sure you copy the stock movement history into products page view
  // detail") -- Load more appends 30-row pages until the ledger total is
  // exhausted.
  const [movementsLoadingMore, setMovementsLoadingMore] = useState(false)
  const loadMoreMovements = async () => {
    if (movementsLoadingMore || movements === null) return
    setMovementsLoadingMore(true)
    try {
      const nextPage = Math.floor(movements.length / 30) + 1
      const response = await getStockLedger({ productId, page: nextPage, pageSize: 30 }) as { items?: LedgerRow[]; total?: number }
      const rows = Array.isArray(response?.items) ? response.items : []
      setMovements((current) => {
        const seen = new Set((current || []).map((row) => row.id))
        return [...(current || []), ...rows.filter((row) => !seen.has(row.id))]
      })
      if (response?.total != null) setMovementsTotal(Number(response.total) || 0)
    } catch {
      // Keep what already loaded; the button stays for a retry.
    } finally {
      setMovementsLoadingMore(false)
    }
  }

  const movementsLoading = movements === null
  const reportLoading = report === null

  // One chip. `count` is shown in parens when > 0 (matching Received dates);
  // `loading` swaps it for a subtle "..." so an unfetched section doesn't read
  // as an empty one.
  const Pill = ({ section, label, count, loading }: {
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
        onClick={() => setOpenSection(section)}
        className={`${LINK_CHIP} ${meta.pill}`}
      >
        <Icon className="h-3.5 w-3.5 shrink-0" />
        <span className="detail-scroll-text min-w-0">{label}</span>
        {loading ? (
          <span className={meta.accent}>...</span>
        ) : count > 0 ? (
          <span className={meta.accent}>({count})</span>
        ) : null}
      </button>
    )
  }

  const movementsBody: ReactNode = (
    <div className="space-y-1">
      {movements === null ? (
        <p className="py-2 text-center text-xs text-gray-400">{tr('loading', 'Loading')}...</p>
      ) : (
        <>
          {movements.map((row) => {
            const expanded = openMovementId === row.id
            // RET-D: the row's own label (a stock-in correction or a Revert), as the Stock Changes ledger words it.
            const typeLabel = translateMovementRowType(row, t as (key: string) => string)
            // The record this movement belongs to, worded exactly as the Stock
            // Change ledger words it. Falls back to the raw id only for the
            // rows that name no record (stock-in session tokens, reverts).
            const receipt = formatHistoryReference(historyReference(row), {
              sale: tr('sale', 'Sale'),
              return: tr('return', 'Return'),
            })
            const revertsId = revertsMovementId(row)
            const revertedById = Number(row.reverted_by_movement_id) > 0 ? Number(row.reverted_by_movement_id) : null
            // A Revert and a Set name no record a person recognises: their link
            // (or nothing) replaces the raw "revert:48026" / "stock-set:..." token.
            const namesNoRecord = revertsId != null || isStockSetMovement(row.reference_id) || row.reference_id == null
            const source = namesNoRecord ? receipt : receipt || `${typeLabel} #${row.reference_id}`
            const linkTo = (id: number, text: string) => {
              return (movements ?? []).some((other) => other.id === id)
                ? <button type="button" className="font-semibold text-blue-700 underline-offset-2 hover:underline dark:text-blue-300" onClick={() => setOpenMovementId(id)}>{text}</button>
                : <span className="font-semibold">{text}</span>
            }
            const batchLabel = row.batch_id
              // batchWord is the fallback prefix for a pre-redesign row that has
              // neither a received_at nor a date-shaped lot code; omitting it
              // renders the English default 'Batch' to a Khmer user.
              ? batchDisplayLabel({ id: row.batch_id, lot_code: row.batch_lot_code, received_at: row.batch_received_at }, tr('batch', 'Received date'))
              : null
            return (
              <div key={row.id}>
                {/* Compact clickable row: date + change + before->after packed
                    left (not spread), the reason truncates, a chevron marks it
                    as openable. Click reveals the full name/value detail. */}
                <button
                  type="button"
                  onClick={() => setOpenMovementId(expanded ? null : row.id)}
                  className="flex w-full items-center gap-2 rounded-lg bg-gray-50 px-2 py-1 text-left text-[11px] transition-colors hover:bg-gray-100 dark:bg-gray-800/60 dark:hover:bg-gray-800"
                >
                  <span className="w-[84px] shrink-0 whitespace-nowrap text-gray-400">{fmtDateTime24(row.created_at)}</span>
                  <span className={`shrink-0 rounded px-1 py-0.5 font-semibold ${movementColorClass(row.movement_type, row.signed_quantity)}`}>
                    {signed(row)} {typeLabel}{revertsId != null ? <span className="font-normal opacity-80"> #{revertsId}</span> : null}
                  </span>
                  {Number(row.reverted_now) ? <span data-revert-tag="reverted" className="shrink-0 rounded bg-gray-200 px-1 text-[10px] font-semibold text-gray-600 dark:bg-gray-700 dark:text-gray-300">{tr('movement_reverted_chip', 'Reverted')}</span> : null}
                  <span className="shrink-0 tabular-nums text-gray-500">{row.before_qty}→{row.after_qty}</span>
                  {/* The receipt leads, the free text follows -- the same
                      order the Stock Change ledger's Reason cell uses. */}
                  <span className="detail-scroll-text min-w-0 flex-1 text-gray-400" title={[receipt, row.reason || ''].filter(Boolean).join(' · ')}>{[receipt, row.reason || ''].filter(Boolean).join(' · ')}</span>
                  <ChevronDown className={`h-3 w-3 shrink-0 text-gray-300 transition-transform ${expanded ? 'rotate-180' : ''}`} />
                </button>
                {expanded ? (
                  <div className="mt-0.5 rounded-lg bg-gray-100/70 px-2.5 py-1.5 text-[11px] dark:bg-gray-800/40">
                    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                      <dt className="text-gray-400">{tr('date', 'Date')}</dt>
                      <dd className="text-gray-700 dark:text-gray-200">{fmtDateTime24(row.created_at)}</dd>
                      <dt className="text-gray-400">{tr('label_change', 'Change')}</dt>
                      <dd className={`font-semibold ${row.signed_quantity > 0 ? 'text-green-600 dark:text-green-300' : row.signed_quantity < 0 ? 'text-red-600 dark:text-red-300' : 'text-gray-600'}`}>{signed(row)} {typeLabel}</dd>
                      <dt className="text-gray-400">{tr('before_after', 'Before → After')}</dt>
                      <dd className="tabular-nums text-gray-700 dark:text-gray-200">{row.before_qty} → {row.after_qty}</dd>
                      {batchLabel ? (<><dt className="text-gray-400">{tr('batch', 'Received date')}</dt><dd className="text-amber-700 dark:text-amber-300">{batchLabel}</dd></>) : null}
                      {source ? (<><dt className="text-gray-400">{tr('source', 'Source')}</dt><dd className="text-gray-700 dark:text-gray-200">{source}</dd></>) : null}
                      {revertsId != null ? (<><dt className="text-gray-400">{tr('revert', 'Revert')}</dt><dd data-revert-links="true">{linkTo(revertsId, tr('movement_reverts_link', 'Reverts #{id}').replace('{id}', String(revertsId)))}</dd></>) : null}
                      {revertedById != null ? (<><dt className="text-gray-400">{tr('movement_reverted_chip', 'Reverted')}</dt><dd data-revert-links="true">{linkTo(revertedById, tr('movement_reverted_by_link', 'Reverted by #{id}').replace('{id}', String(revertedById)))}</dd></>) : null}
                      {row.reason ? (<><dt className="text-gray-400">{tr('reason', 'Reason')}</dt><dd className="text-gray-700 dark:text-gray-200">{row.reason}</dd></>) : null}
                    </dl>
                  </div>
                ) : null}
              </div>
            )
          })}
          {!movements.length ? <p className="py-2 text-center text-gray-400">{tr('no_data_found', 'No data found')}</p> : null}
          {movements.length < movementsTotal ? (
            <button
              type="button"
              onClick={() => void loadMoreMovements()}
              disabled={movementsLoadingMore}
              className="w-full rounded-lg border border-dashed border-gray-200 py-1.5 text-center text-xs text-gray-500 transition hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:text-gray-400 dark:hover:bg-gray-800"
            >
              {movementsLoadingMore
                ? `${tr('loading', 'Loading')}...`
                : `${tr('load_more', 'Load more')} (${movements.length}/${movementsTotal})`}
            </button>
          ) : null}
        </>
      )}
    </div>
  )

  const salesBody: ReactNode = (
    <div>
      <ChipRail label={tr('sales', 'Sales')} className="mb-1.5">
        <RailChip selected={salesMode === 'by_day'} onClick={() => setSalesMode('by_day')}>{tr('daily', 'Daily')}</RailChip>
        <RailChip selected={salesMode === 'by_month'} onClick={() => setSalesMode('by_month')}>{tr('monthly', 'Monthly')}</RailChip>
      </ChipRail>
      <div className="space-y-1">
        {salesRows.map((row) => {
          const apiMode = salesMode === 'by_month' ? 'month' : 'day'
          const key = `${apiMode}:${row.period}`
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
        const open = openSupplierKey === supplier.supplier_key
        const drill = supplierDrill[supplier.supplier_key]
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

  const floats: Record<Exclude<OpenSection, null>, { title: string; count: number; body: ReactNode }> = {
    movements: { title: tr('stock_change_ledger', 'Stock Changes'), count: movementsTotal, body: movementsBody },
    sales: { title: tr('sales', 'Sales'), count: salesTxCount, body: salesBody },
    suppliers: { title: tr('suppliers', 'Suppliers'), count: suppliersCount, body: suppliersBody },
  }
  const active = openSection ? floats[openSection] : null

  return (
    <div className="flex flex-wrap gap-1.5">
      {leadingPills}
      <Pill section="movements" label={tr('stock_change_ledger', 'Stock Changes')} count={movementsTotal} loading={movementsLoading} />
      <Pill section="sales" label={tr('sales', 'Sales')} count={salesTxCount} loading={reportLoading} />
      {canViewSupplier(user) ? <Pill section="suppliers" label={tr('suppliers', 'Suppliers')} count={suppliersCount} loading={reportLoading} /> : null}
      {loadError ? <p role="alert" className="ui-error basis-full"><Sentences text={loadError} /></p> : null}

      {active && typeof document !== 'undefined' ? createPortal((
        <div
          className="modal-viewport-safe fixed inset-0 z-[1070] flex items-end justify-center bg-black/50 p-0 sm:items-center sm:p-4"
          onClick={() => setOpenSection(null)}
        >
          <div
            className="modal-panel-safe flex w-full flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl sm:max-w-lg sm:rounded-2xl dark:bg-gray-800 pb-[env(safe-area-inset-bottom)] sm:pb-0"
            onClick={(event) => event.stopPropagation()}
          >
            {/* Compact title bar (user ask): smaller title on its own line with
                the product barcode beneath it for context, tighter padding than
                the old p-4 so the header stops eating the pane. */}
            <div className="flex items-center justify-between gap-2 border-b border-gray-200 px-3 py-1.5 dark:border-gray-700">
              <div className="min-w-0">
                <p className="detail-scroll-text text-xs font-semibold text-gray-900 dark:text-white">
                  {active.title}
                  {active.count > 0 ? <span className="ml-1 font-normal text-gray-400">({active.count})</span> : null}
                </p>
                {barcode ? <p className="detail-scroll-text font-mono text-[10px] leading-tight text-gray-400">{barcode}</p> : null}
              </div>
              <button
                type="button"
                onClick={() => setOpenSection(null)}
                aria-label={tr('close', 'Close')}
                className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200"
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
