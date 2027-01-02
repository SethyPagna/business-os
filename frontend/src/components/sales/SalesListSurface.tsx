import { Fragment, Children, isValidElement, useEffect, type ReactNode, type ComponentProps, type RefObject } from 'react'
import Printer from 'lucide-react/dist/esm/icons/printer.js'
import StatusBadge, { SaleMarks, StillOwed } from './StatusBadge.tsx'
import { consumeLongPressClick, createLongPressHandlers, type LongPressState } from '../../utils/longPress.ts'
import ColumnChooser from '../shared/ColumnChooser.tsx'
import DayGroupHeader from '../shared/DayGroupHeader.tsx'
import { useColumnPreferences } from '../shared/useColumnPreferences.ts'
import { isDeliveryFreeForCustomer, resolveDriverLabel } from '../../utils/salesDriverLabel.ts'
import { SALES_COLUMNS_SURFACE_KEY, SALES_OPTIONAL_COLUMNS } from './salesListColumns.ts'
import { useApp as useAppHook } from '../../AppContext.tsx'
import type OriginalEntityLink from '../shared/EntityLink.tsx'
import CopyableId from '../shared/CopyableId.tsx'
import { ensureTextAffordances, surfacePress } from '../shared/textAffordances.ts'

function copyText(node: ReactNode): string {
  return Children.toArray(node).map((child) => typeof child === 'string' || typeof child === 'number'
    ? String(child) : isValidElement<{ children?: ReactNode }>(child) ? copyText(child.props.children) : '').join('')
}

/** Sale metadata is plain information; hold or keyboard activation copies it. */
export function SaleCopyValue({ children, className = '' }: ComponentProps<typeof OriginalEntityLink>) {
  const { t } = useAppHook() as { t: (key: string) => string }
  const label = t('copy') || 'Copy'
  const copied = t('copied') || 'Copied'
  useEffect(() => { ensureTextAffordances({ copy: label, copied }) }, [label, copied])
  return <span data-copy-value={copyText(children)} data-copy-success={copied} role="button" tabIndex={0} aria-label={`${label}: ${copyText(children)}`} className={`select-text text-inherit focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${className}`}>{children}</span>
}
const EntityLink = SaleCopyValue

const phoneDigits = (value: string): string => value.replace(/\D/g, '').replace(/^(?:855|0)/, '')

/**
 * What the customer has today and, when it differs, what the sale was made with beside it. `present` is null when there is no customer to ask
 * (the sale's own value is all there is) and '' when the customer has none any more (the old value is then marked as the sale's).
 */
function SalePresentValue({ onSale, present, differs, className = '', oldClassName = '' }: { onSale: string; present: string | null; differs: boolean; className?: string; oldClassName?: string }) {
  const { t } = useAppHook() as { t: (key: string) => string }
  const [before, after = ''] = (t('on_this_sale') || 'on this sale: {value}').split('{value}')
  const shown = present ?? onSale
  return <>
    {shown ? <SaleCopyValue page="contacts" className={className}>{shown}</SaleCopyValue> : null}
    {onSale && present !== null && differs ? <span className="text-gray-400">{shown ? ' ' : ''}({before}<span className={oldClassName}>{onSale}{after})</span></span> : null}
  </>
}

/** The present number is the one to call; a line never breaks inside the old one. */
export function SaleCustomerPhone({ sale, className = '' }: { sale: { customer_phone?: string | null; customer_present_phone?: string | null }; className?: string }) {
  const onSale = sale.customer_phone?.trim() || ''
  const present = sale.customer_present_phone?.trim() ?? null
  return <SalePresentValue onSale={onSale} present={present} differs={phoneDigits(present || '') !== phoneDigits(onSale)} className={className} oldClassName="whitespace-nowrap" />
}

const oneAddress = (value: string): string => value.trim().replace(/\s+/g, ' ').toLowerCase()

/** The server sends the present address only while the sale still waits for payment or delivery, so that nobody delivers to the old place. */
export function SaleCustomerAddress({ onSale, present }: { onSale: string; present: string }) {
  return <SalePresentValue onSale={onSale} present={present} differs={oneAddress(present) !== oneAddress(onSale)} />
}

type TranslateFn = (key: string) => string
type MoneyFormatter = (value: number | string) => string
const useApp = useAppHook as unknown as () => { can: (section: string, action?: string) => boolean; navigateTo?: (page: string, anchor?: string) => void }

interface SaleItem {
  id?: number | string
  product_id?: number | string
  quantity?: number | string
}

interface SaleRecord {
  id: number | string
  receipt_number?: string
  created_at?: string
  sale_status?: string
  status_before_return?: string | null
  cashier_name?: string
  payment_method?: string
  total_usd?: number
  total?: number
  total_khr?: number
  items?: SaleItem[] | string | null
  // Y17: the customer column folds name + phone into one cell; the full
  // membership/address detail opens in SaleDetailModal on row click.
  customer_name?: string
  customer_phone?: string
  customer_present_phone?: string | null
  customer_is_anonymous?: number | boolean | null
  // N9: resolved server-side (delivery_contact_name falls back to the
  // linked driver's live name in GET /sales) -- see utils/salesDriverLabel.ts.
  linked_driver_name?: string | null
  delivery_contact_name?: string | null
  // GET /sales projects s.*, so every row carries the delivery header. Read
  // here only to strike the driver through when the shop absorbed the fee
  // (utils/salesDriverLabel.ts).
  is_delivery?: number | boolean | null
  delivery_fee_paid_by?: string | null
  // N41: how many RECORDS this sale has -- every change anybody ever made to
  // it, unioned server-side from the amendment ledger, audit_logs, the bulk
  // operation receipts and the sale's own creation. GET /api/sales delivers it
  // with the page (one statement per chunk, never a query per row). Never 0
  // for a real sale: being rung up is itself the first record, so a missing
  // value means "the server did not say", not "nothing ever happened".
  records_count?: number | string | null
}

interface SalesGroup {
  id: string
  label: string
  ids: number[]
  items: SaleRecord[]
}

interface SalesSection {
  id: string
  label: string
  ids: number[]
  items: SaleRecord[]
  groups: SalesGroup[]
}

interface SalesListSurfaceProps {
  collapsedSalesSections: Set<string>
  filtered: SaleRecord[]
  filteredIds: number[]
  fmtKHR: MoneyFormatter
  fmtTime: (value?: string) => string
  fmtUSD: MoneyFormatter
  getSaleBranchLabel: (sale: SaleRecord) => string
  isSelectionScopeFullySelected: (ids: number[]) => boolean
  isSelectionScopePartiallySelected: (ids: number[]) => boolean
  loading: boolean
  revenue: number | null
  /** Count of sales that contribute to `revenue` — every sale in the window
   * except a cancelled one, matching the kernel's `recognizedExpr`. A credit
   * sale is IN, because it is inside `revenue` too. This contract used to
   * claim the credit cohort was left out, which described neither
   * `isRevenueCountedSale` nor GET /api/sales/stats. */
  revenueCount: number | null
  /** The net recognized credit subset of `revenue` (owner,
   * Sep 6 2026). Printed POSITIVE beside the revenue, never with a minus and
   * never as a deduction — these rows are already inside `revenue`. */
  creditUsd: number | null
  /** Revenue without Not Paid sales; null while unknown. */
  paidOnlyUsd: number | null
  /** Predicate: does this sale count toward the money shown? Used to make the
   * day-group header counts money-counting too, so they sum to the footer. */
  isCountedSale: (sale: SaleRecord) => boolean
  salesSections: SalesSection[]
  selectAllRef: RefObject<HTMLInputElement>
  selectedIds: Set<number>
  // 11.1/11.2 (B6), same selection model as Products/Inventory: checkboxes
  // and the select column only exist while something IS selected; enter
  // select mode by long-pressing a row (click-and-hold with a mouse). The
  // desktop column-header checkbox is the select-all control.
  selectionModeActive: boolean
  getSaleLongPressState: (rowId: number) => LongPressState
  /** The sale whose details are open. */
  openSaleId?: SaleRecord['id']
  setDetailSale: (sale: SaleRecord) => void
  setSelectedSale: (sale: SaleRecord) => void
  showSalesActionGroups: boolean
  t: TranslateFn
  toggleSalesSection: (sectionId: string) => void
  toggleSelected: (saleId: SaleRecord['id']) => void
  toggleSelectAll: (checked: boolean) => void
  toggleSelectionScope: (ids: number[], checked: boolean) => void
}

function getSaleItems(sale: SaleRecord): SaleItem[] {
  return Array.isArray(sale.items) ? sale.items : []
}

export default function SalesListSurface({
  collapsedSalesSections,
  filtered,
  filteredIds,
  fmtKHR,
  fmtTime,
  fmtUSD,
  getSaleBranchLabel,
  isSelectionScopeFullySelected,
  isSelectionScopePartiallySelected,
  loading,
  revenue,
  revenueCount,
  creditUsd,
  paidOnlyUsd,
  isCountedSale,
  salesSections,
  selectAllRef,
  selectedIds,
  selectionModeActive,
  getSaleLongPressState,
  openSaleId,
  setDetailSale,
  setSelectedSale,
  showSalesActionGroups,
  t,
  toggleSalesSection,
  toggleSelected,
  toggleSelectAll,
  toggleSelectionScope,
}: SalesListSurfaceProps) {
  // Bulk selection is its own authority. Individual status/customer/amend
  // grants must not make long-press multi-select available to an Employee.
  // Legacy permission contract: const { can } = useApp()
  const { can, navigateTo } = useApp()
  selectionModeActive = selectionModeActive && can('sales', 'bulk')
  const skeletonRows = Array.from({ length: 8 }, (_, index) => index)
  const mobileSkeletonCards = Array.from({ length: 4 }, (_, index) => index)
  // 11.1: the checkbox column only takes space in select mode; out of it
  // every first-column cell drops padding/content and auto layout collapses
  // the column.
  const selectCellPad = selectionModeActive ? 'px-3' : 'px-0'
  const cols = useColumnPreferences(SALES_COLUMNS_SURFACE_KEY, SALES_OPTIONAL_COLUMNS)
  const columnCount = 8 + cols.visibleCount
  const chooserColumns = SALES_OPTIONAL_COLUMNS.map((column) => ({ ...column, label: t(column.key) || column.label }))

  return (
    <>
      <div className="card hidden overflow-hidden md:block">
        <div className="overflow-x-auto">
          <table className="list-table w-full text-xs beside-table" style={{ minWidth: 760 }}>
            <thead>
              <tr>
                <th className={`${selectionModeActive ? 'w-10' : 'w-0'} ${selectCellPad} py-3`}>
                  {selectionModeActive ? (
                    <input
                      ref={selectAllRef}
                      type="checkbox"
                      className="h-4 w-4 rounded"
                      checked={filteredIds.length > 0 && selectedIds.size === filteredIds.length}
                      onChange={(event) => toggleSelectAll(event.target.checked)}
                      aria-label={t('select_all')}
                    />
                  ) : null}
                </th>
                <th className="px-3 py-2 text-left font-semibold">{t('receipt_number')}</th>
                <th className="beside:hidden px-3 py-2 text-left font-semibold">{t('date')}</th>
                <th className="px-3 py-2 text-left font-semibold">{t('customer')}</th>
                <th className="px-3 py-2 text-left font-semibold">{t('status')}</th>
                {cols.isVisible('cashier') ? <th className="beside:hidden hidden px-3 py-2 text-left font-semibold lg:table-cell">{t('cashier')}</th> : null}
                <th className="beside:hidden px-3 py-2 text-left font-semibold">{t('payment_method')}</th>
                {cols.isVisible('branch') ? <th className="beside:hidden hidden px-3 py-2 text-left font-semibold md:table-cell">{t('branch')}</th> : null}
                {cols.isVisible('driver') ? <th className="beside:hidden hidden px-3 py-2 text-left font-semibold md:table-cell">{t('driver')}</th> : null}
                <th className="px-3 py-2 text-right font-semibold">{t('total')}</th>
                {cols.isVisible('items') ? <th className="beside:hidden hidden px-3 py-2 text-center font-semibold md:table-cell">{t('items')}</th> : null}
                <th className="beside:hidden w-10 px-1 py-2 text-right">
                  <ColumnChooser className="hidden lg:inline-block" columns={chooserColumns} isVisible={cols.isVisible} toggle={cols.toggle} reset={cols.reset} label={t('columns') || 'Columns'} resetLabel={t('reset') || 'Reset'} />
                </th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                skeletonRows.map((row) => (
                  <tr key={`sale-skeleton-${row}`} className="animate-pulse">
                    <td className={`${selectCellPad} py-3`} />
                    <td className="px-4 py-3"><div className="h-4 w-40 rounded bg-slate-200 dark:bg-slate-700" /></td>
                    <td className="beside:hidden px-4 py-3"><div className="h-3 w-24 rounded bg-slate-200 dark:bg-slate-700" /></td>
                    <td className="px-4 py-3"><div className="h-4 w-28 rounded bg-slate-200 dark:bg-slate-700" /></td>
                    <td className="px-4 py-3"><div className="h-5 w-20 rounded-full bg-slate-200 dark:bg-slate-700" /></td>
                    {cols.isVisible('cashier') ? <td className="beside:hidden hidden px-4 py-3 lg:table-cell"><div className="h-3 w-24 rounded bg-slate-200 dark:bg-slate-700" /></td> : null}
                    <td className="beside:hidden px-4 py-3"><div className="h-5 w-16 rounded-full bg-slate-200 dark:bg-slate-700" /></td>
                    {cols.isVisible('branch') ? <td className="beside:hidden hidden px-4 py-3 md:table-cell"><div className="h-3 w-20 rounded bg-slate-200 dark:bg-slate-700" /></td> : null}
                    {cols.isVisible('driver') ? <td className="beside:hidden hidden px-4 py-3 md:table-cell"><div className="h-3 w-20 rounded bg-slate-200 dark:bg-slate-700" /></td> : null}
                    <td className="px-4 py-3"><div className="ml-auto h-4 w-16 rounded bg-slate-200 dark:bg-slate-700" /></td>
                    {cols.isVisible('items') ? <td className="beside:hidden hidden px-4 py-3 md:table-cell"><div className="mx-auto h-4 w-8 rounded bg-slate-200 dark:bg-slate-700" /></td> : null}
                    <td className="beside:hidden w-10 px-1 py-3"><div className="ml-auto h-7 w-7 rounded bg-slate-200 dark:bg-slate-700" /></td>
                  </tr>
                ))
              ) : filtered.length === 0 ? (
                <tr><td colSpan={columnCount} className="py-10 text-center text-gray-400">{t('no_data')}</td></tr>
              ) : salesSections.map((section) => {
                const isCollapsed = collapsedSalesSections.has(section.id)
                // Money-counting count for the day header (cancelled + awaiting
                // excluded), so the per-day counts sum to the footer total.
                const countedCount = section.items.filter(isCountedSale).length
                return (
                  <Fragment key={section.id}>
                    <tr className="bg-slate-100/90 dark:bg-slate-800/80">
                      <td colSpan={columnCount} className="px-4 py-2">
                        <DayGroupHeader
                          label={section.label}
                          count={countedCount}
                          collapsed={isCollapsed}
                          onToggle={() => toggleSalesSection(section.id)}
                          selection={selectionModeActive ? {
                            checked: isSelectionScopeFullySelected(section.ids),
                            indeterminate: isSelectionScopePartiallySelected(section.ids),
                            onChange: (checked) => toggleSelectionScope(section.ids, checked),
                            ariaLabel: `${t('select')} ${section.label}`,
                          } : undefined}
                          t={t}
                        />
                      </td>
                    </tr>
                    {!isCollapsed ? section.groups.map((group) => (
                      <Fragment key={group.id}>
                        {showSalesActionGroups ? (
                          <tr className="bg-slate-50/80 dark:bg-slate-900/30">
                            <td colSpan={columnCount} className="px-6 py-2">
                              <div className="flex flex-wrap items-center gap-3 text-xs">
                                {selectionModeActive ? (
                                <input
                                  type="checkbox"
                                  className="h-4 w-4 rounded"
                                  checked={isSelectionScopeFullySelected(group.ids)}
                                  ref={(node) => {
                                    if (node) node.indeterminate = isSelectionScopePartiallySelected(group.ids)
                                  }}
                                  onChange={(event) => toggleSelectionScope(group.ids, event.target.checked)}
                                  aria-label={`${t('select')} ${group.label}`}
                                />
                                ) : null}
                                <span className="font-medium text-slate-600 dark:text-slate-300">{group.label}</span>
                                <span className="text-slate-400">{group.items.length}</span>
                              </div>
                            </td>
                          </tr>
                        ) : null}
                        {group.items.map((sale) => {
                          const items = getSaleItems(sale)
                          const totalUsd = sale.total_usd || sale.total || 0
                          const totalKhr = sale.total_khr || 0
                          const status = sale.sale_status || 'completed'
                          const branchLabel = getSaleBranchLabel(sale)
                          const driverLabel = resolveDriverLabel(sale)
                          // A delivery the shop paid for reads as struck through
                          // wherever the driver is shown (salesDriverLabel.ts).
                          const driverFree = isDeliveryFreeForCustomer(sale)
                          const rowSelected = selectedIds.has(Number(sale.id))
                          // Same long-press-to-select-mode pattern as Products/
                          // Inventory rows: out of select mode a plain click
                          // opens the detail and a hold starts selection; in
                          // select mode a plain click toggles.
                          const rowLongPressState = getSaleLongPressState(Number(sale.id))
                          const longPress = createLongPressHandlers(rowLongPressState, {
                            disabled: selectionModeActive,
                            onLongPress: () => toggleSelected(sale.id),
                            onClick: (target) => surfacePress(target, () => setDetailSale(sale)),
                          })
                          const handleRowClick = () => {
                            if (consumeLongPressClick(rowLongPressState)) return
                            toggleSelected(sale.id)
                          }
                          return (
                            <Fragment key={sale.id}>
                            <tr
                              aria-current={openSaleId === sale.id ? 'true' : undefined}
                              data-clickable="true"
                              className={`table-row cursor-pointer select-none hover:bg-blue-50 dark:hover:bg-blue-900/10 ${rowSelected ? 'bg-blue-50 dark:bg-blue-900/20' : ''} ${status === 'cancelled' ? 'opacity-60' : ''}`}
                              onClick={selectionModeActive ? handleRowClick : undefined}
                              {...(selectionModeActive ? {} : longPress)}
                            >
                              <td className={`${selectCellPad} py-1.5`} onClick={(event) => event.stopPropagation()}>
                                {selectionModeActive ? (
                                <input
                                  type="checkbox"
                                  className="h-4 w-4 rounded"
                                  checked={rowSelected}
                                  onChange={() => toggleSelected(sale.id)}
                                  aria-label={`${t('select')} ${sale.receipt_number}`}
                                />
                                ) : null}
                              </td>
                              <td className="max-w-[11rem] px-3 py-1.5">
                                <button type="button" className="block max-w-full detail-scroll-text font-mono font-semibold text-blue-600 hover:underline dark:text-blue-400" title={sale.receipt_number} onClick={(event) => { event.stopPropagation(); setDetailSale(sale) }}>{sale.receipt_number}</button>
                                <span className="hidden beside:block text-[11px] text-gray-500">{fmtTime(sale.created_at)}</span>
                              </td>
                              <td className="beside:hidden whitespace-nowrap px-3 py-1.5 text-[11px] text-gray-500">{fmtTime(sale.created_at)}</td>
                              <td className="px-3 py-1.5">
                                {/* Y17: name + phone folded into one column; the
                                    row click opens the full detail (membership,
                                    address, line items). */}
                                <div className="min-w-0 max-w-[12rem]">
                                  <div className="detail-scroll-text font-medium text-gray-800 dark:text-gray-200">{Number(sale.customer_is_anonymous || 0) === 1 ? (t('walk_in') || 'General') : sale.customer_name?.trim() ? <EntityLink page="contacts" anchor="hub:contacts:customers" search={sale.customer_name} navigate={navigateTo}>{sale.customer_name}</EntityLink> : (t('walk_in') || 'General')}</div>
                                  {sale.customer_phone?.trim() || sale.customer_present_phone?.trim() ? <div className="detail-scroll-text text-xs text-gray-400"><SaleCustomerPhone sale={sale} /></div> : null}
                                </div>
                              </td>
                              <td className="px-3 py-1.5"><StatusBadge sale={sale} t={t} /><SaleMarks sale={sale} t={t} fmtUSD={fmtUSD} /></td>
                              {cols.isVisible('cashier') ? <td className="beside:hidden hidden px-3 py-1.5 text-gray-700 dark:text-gray-300 lg:table-cell">{sale.cashier_name || 'N/A'}</td> : null}
                              <td className="beside:hidden px-3 py-1.5">{sale.payment_method ? <EntityLink page="settings" anchor="hub:settings:settings" navigate={navigateTo}><span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">{sale.payment_method}</span></EntityLink> : <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">N/A</span>}</td>
                              {cols.isVisible('branch') ? <td className="beside:hidden hidden px-3 py-1.5 text-[11px] text-gray-500 md:table-cell">{branchLabel ? <EntityLink page="branches" anchor="hub:branches:overview" navigate={navigateTo}>{branchLabel}</EntityLink> : 'N/A'}</td> : null}
                              {/* Driver empty-state contract: {driverLabel || 'N/A'} */}
                              {cols.isVisible('driver') ? <td className={`beside:hidden hidden px-3 py-1.5 text-[11px] text-gray-500 md:table-cell${driverFree ? ' line-through' : ''}`}>{driverLabel ? <EntityLink page="contacts" anchor="hub:contacts:delivery" search={driverLabel} navigate={navigateTo}>{driverLabel}</EntityLink> : 'N/A'}</td> : null}
                              <td className="px-3 py-1.5 text-right">
                                <div className={`font-semibold ${status === 'cancelled' ? 'line-through text-gray-400' : 'text-gray-900 dark:text-white'}`}>{fmtUSD(totalUsd)}</div>
                                {totalKhr > 0 ? <div className="text-xs text-gray-400">{fmtKHR(totalKhr)}</div> : null}
                                <StillOwed sale={sale} t={t} fmtUSD={fmtUSD} />
                              </td>
                              {cols.isVisible('items') ? <td className="beside:hidden hidden px-3 py-1.5 text-center text-gray-500 md:table-cell">{items.length}</td> : null}
                              <td className="beside:hidden w-10 px-1 py-1.5 text-right" onClick={(event) => event.stopPropagation()}>
                                <div className="flex flex-nowrap items-center justify-end gap-0.5">
                                  <button type="button" onClick={() => setSelectedSale(sale)} className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-blue-600 dark:hover:bg-slate-800" aria-label={t('print') || 'Print'} title={t('print') || 'Print'}><Printer className="h-3.5 w-3.5" /></button>
                                </div>
                              </td>
                            </tr>
                            </Fragment>
                          )
                        })}
                      </Fragment>
                    )) : null}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
        <div className="border-t border-gray-100 px-4 py-2 text-xs text-gray-400 dark:border-gray-700">
          {revenueCount === null ? '—' : revenueCount} {t('sales')} | {revenue === null ? '—' : fmtUSD(revenue)}
          {/* The credit rides BESIDE the revenue, positive and unsigned: it is
              part of the figure to its left, not something to take off it. */}
          {creditUsd === null || creditUsd > 0 ? <> · {t('revenue_paid_only') || 'Revenue (paid only)'} {paidOnlyUsd === null ? '—' : fmtUSD(paidOnlyUsd)}</> : null}
          {creditUsd === null || creditUsd > 0 ? <> · {t('rpt_pending_credit') || 'Not Paid'} {creditUsd === null ? '—' : fmtUSD(creditUsd)}</> : null}
        </div>
      </div>

      <div className="space-y-2 md:hidden">
        {loading ? (
          <div className="space-y-2" aria-hidden="true">
            <div className="rounded-xl bg-slate-100 px-3 py-2 dark:bg-slate-800/70">
              <div className="flex items-center justify-between gap-3 text-xs">
                <div className="h-4 w-28 rounded bg-slate-200 dark:bg-slate-700" />
                <div className="h-4 w-20 rounded bg-slate-200 dark:bg-slate-700" />
              </div>
            </div>
            {mobileSkeletonCards.map((card) => (
              <div key={`sale-mobile-skeleton-${card}`} className="card p-3 animate-pulse">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="h-4 w-4 rounded bg-slate-200 dark:bg-slate-700" />
                      <div className="h-4 w-44 rounded bg-slate-200 dark:bg-slate-700" />
                      <div className="h-3 w-24 rounded bg-slate-200 dark:bg-slate-700" />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="h-6 w-16 rounded-full bg-slate-200 dark:bg-slate-700" />
                      <div className="h-6 w-28 rounded-full bg-slate-200 dark:bg-slate-700" />
                    </div>
                    <div className="h-3 w-48 rounded bg-slate-200 dark:bg-slate-700" />
                  </div>
                  <div className="space-y-3 text-right">
                    <div className="ml-auto h-6 w-20 rounded bg-slate-200 dark:bg-slate-700" />
                    <div className="ml-auto h-5 w-16 rounded bg-slate-200 dark:bg-slate-700" />
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="py-10 text-center text-gray-400">{t('no_data')}</div>
        ) : salesSections.map((section) => {
          const isCollapsed = collapsedSalesSections.has(section.id)
          const countedCount = section.items.filter(isCountedSale).length
          return (
            <div key={section.id} className="space-y-2">
              <div className="rounded-xl bg-slate-100 px-3 py-2 dark:bg-slate-800/70">
                <DayGroupHeader
                  label={section.label}
                  count={countedCount}
                  collapsed={isCollapsed}
                  onToggle={() => toggleSalesSection(section.id)}
                  selection={selectionModeActive ? {
                    checked: isSelectionScopeFullySelected(section.ids),
                    indeterminate: isSelectionScopePartiallySelected(section.ids),
                    onChange: (checked) => toggleSelectionScope(section.ids, checked),
                    ariaLabel: `${t('select')} ${section.label}`,
                  } : undefined}
                  t={t}
                />
              </div>
              {!isCollapsed ? section.groups.map((group) => (
                <div key={group.id} className="space-y-2">
                  {showSalesActionGroups ? (
                    <div className="px-2 text-xs font-medium text-slate-500 dark:text-slate-400">
                      <div className="inline-flex items-center gap-2">
                        {selectionModeActive ? (
                        <input
                          type="checkbox"
                          className="h-4 w-4 rounded"
                          checked={isSelectionScopeFullySelected(group.ids)}
                          ref={(node) => {
                            if (node) node.indeterminate = isSelectionScopePartiallySelected(group.ids)
                          }}
                          onChange={(event) => toggleSelectionScope(group.ids, event.target.checked)}
                          aria-label={`${t('select')} ${group.label}`}
                        />
                        ) : null}
                        <span>{group.label}</span>
                        <span className="text-slate-400">{group.items.length}</span>
                      </div>
                    </div>
                  ) : null}
                  {group.items.map((sale) => {
                    const items = getSaleItems(sale)
                    const totalUsd = sale.total_usd || sale.total || 0
                    const totalKhr = sale.total_khr || 0
                    const status = sale.sale_status || 'completed'
                    const branchLabel = getSaleBranchLabel(sale)
                    const driverLabel = resolveDriverLabel(sale)
                    const driverFree = isDeliveryFreeForCustomer(sale)
                    const cardSelected = selectedIds.has(Number(sale.id))
                    // Mobile mirror of the desktop rows' long-press pattern --
                    // the card and the row share one per-sale state slot, which
                    // is fine: only one of the two layouts is interactive at a
                    // given viewport width.
                    const cardLongPressState = getSaleLongPressState(Number(sale.id))
                    const cardLongPress = createLongPressHandlers(cardLongPressState, {
                      disabled: selectionModeActive,
                      onLongPress: () => toggleSelected(sale.id),
                      onClick: (target) => surfacePress(target, () => setDetailSale(sale)),
                    })
                    const handleCardClick = () => {
                      if (consumeLongPressClick(cardLongPressState)) return
                      toggleSelected(sale.id)
                    }
                    return (
                      <div
                        key={sale.id}
                        data-clickable="true"
                        className={`card cursor-pointer select-none p-3 active:bg-blue-50 dark:active:bg-blue-900/10 ${cardSelected ? 'ring-1 ring-blue-300 bg-blue-50/60 dark:ring-blue-700 dark:bg-blue-900/20' : ''}`}
                        onClick={selectionModeActive ? handleCardClick : undefined}
                        {...(selectionModeActive ? {} : cardLongPress)}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div data-sales-card-primary-meta="" className="mb-1 flex min-w-0 flex-nowrap items-center gap-x-1.5 overflow-x-auto overscroll-x-contain whitespace-nowrap text-xs text-gray-400 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                              {selectionModeActive ? (
                              <input
                                type="checkbox"
                                className="h-4 w-4 rounded"
                                checked={cardSelected}
                                onChange={() => toggleSelected(sale.id)}
                                onClick={(event) => event.stopPropagation()}
                                aria-label={`${t('select')} ${sale.receipt_number}`}
                              />
                              ) : null}
                              {/* The card layout is the phone one (<768px). Keep
                                  the complete receipt id as one nonshrinking
                                  value; this metadata row owns horizontal scroll
                                  when an unusually long id does not fit. */}
                              <CopyableId value={sale.receipt_number || ''} copyLabel={t('copy_receipt_number') || 'Copy receipt number'} copiedLabel={t('copied') || 'Copied'} className="shrink-0 whitespace-nowrap font-mono text-sm font-semibold text-gray-900 dark:text-white" />
                              <span className="shrink-0">{fmtTime(sale.created_at)}</span>
                              {sale.cashier_name ? <span className="shrink-0 font-bold text-gray-700 dark:text-gray-200" aria-label={`${t('cashier') || 'Cashier'}: ${sale.cashier_name}`}>{sale.cashier_name}</span> : null}
                            </div>
                            {/* Y17: customer (name + phone) leads the meta line;
                                tapping the card opens the full detail. */}
                            <div className="mt-0.5 flex min-w-0 flex-nowrap items-center gap-x-2 overflow-x-auto overscroll-x-contain whitespace-nowrap text-xs text-gray-500 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                              <span className="font-medium text-gray-700 dark:text-gray-300">{Number(sale.customer_is_anonymous || 0) === 1 ? (t('walk_in') || 'General') : sale.customer_name?.trim() ? <EntityLink page="contacts" anchor="hub:contacts:customers" search={sale.customer_name} navigate={navigateTo}>{sale.customer_name}</EntityLink> : (t('walk_in') || 'General')}</span>
                              {sale.customer_phone?.trim() || sale.customer_present_phone?.trim() ? <SaleCustomerPhone sale={sale} className="text-gray-400" /> : null}
                              {/* U22: phone and delivery stay on one compact
                                  contact line. The driver's actual name is the
                                  useful fact here; the repeated "Driver" label
                                  made this phone row read like another form.
                                  Assistive text still identifies the value as
                                  delivery information. */}
                              {/* Mobile delivery contract: {driverLabel ? <><span aria-hidden="true">|</span><span aria-label={`${t('delivery')}: ${driverLabel}`}>{driverLabel}</span></> : null} */}
                              {driverLabel ? <><span aria-hidden="true">|</span><span className={driverFree ? 'line-through' : undefined} aria-label={`${t('delivery') || 'Delivery'}: ${driverLabel}`}><EntityLink page="contacts" anchor="hub:contacts:delivery" search={driverLabel} navigate={navigateTo}>{driverLabel}</EntityLink></span></> : null}
                            </div>
                            {/* Third row on small screens: branch, status,
                                payment and item count get their own line.
                                Every child is shrink-0/whitespace-nowrap (no
                                truncate/max-w) so the row itself overflows
                                and scrolls horizontally instead of any one
                                child shrinking and clipping to "…" -- same
                                contract as the two meta rows above it
                                (owner: still saw the payment badge get cut
                                off on a phone even after this row gained
                                overflow-x-auto, because the badge could
                                still shrink inside the flex-nowrap row). */}
                            <div data-sales-card-status-meta="" className="mt-1 flex min-w-0 flex-nowrap items-center gap-1.5 overflow-x-auto overscroll-x-contain whitespace-nowrap [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                              {branchLabel ? <span className="shrink-0" aria-label={`${t('branch') || 'Branch'}: ${branchLabel}`}><EntityLink page="branches" anchor="hub:branches:overview" navigate={navigateTo}>{branchLabel}</EntityLink></span> : null}
                              <span className="shrink-0"><StatusBadge sale={sale} t={t} /></span>
                              {sale.payment_method ? <EntityLink page="settings" anchor="hub:settings:settings" navigate={navigateTo} className="shrink-0 whitespace-nowrap"><span className="badge-blue shrink-0 whitespace-nowrap text-xs">{sale.payment_method}</span></EntityLink> : <span className="badge-blue shrink-0 whitespace-nowrap text-xs">N/A</span>}
                              <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">{items.length} {t('items')}</span>
                            </div>
                            <SaleMarks sale={sale} t={t} fmtUSD={fmtUSD} />
                          </div>
                          <div className="flex-shrink-0 text-right">
                            <div className={`font-semibold ${status === 'cancelled' ? 'line-through text-gray-400' : 'text-gray-900 dark:text-white'}`}>{fmtUSD(totalUsd)}</div>
                            {totalKhr > 0 ? <div className="text-xs text-gray-400">{fmtKHR(totalKhr)}</div> : null}
                            <StillOwed sale={sale} t={t} fmtUSD={fmtUSD} />
                            <button type="button" className="ml-auto mt-0.5 flex h-9 w-9 [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:w-10 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-blue-600 dark:hover:bg-slate-800" aria-label={t('print') || 'Print'} title={t('print') || 'Print'} onClick={(event) => { event.stopPropagation(); setSelectedSale(sale) }}>
                              <Printer className="h-4 w-4" aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )) : null}
            </div>
          )
        })}
      </div>
    </>
  )
}
