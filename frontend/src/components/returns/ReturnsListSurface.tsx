import { surfacePress } from '../shared/textAffordances.ts'
import HiddenColumns from '../shared/HiddenColumns.tsx'
import Sentences from '../shared/Sentences.tsx'
import { Fragment, useEffect, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { supplierDisplay } from '../../utils/supplierDisplay.ts'
import { returnReasonWords } from './helpers/returnReasonPresets.ts'
import { consumeLongPressClick, createLongPressHandlers, type LongPressState } from '../../utils/longPress.ts'
import ColumnChooser from '../shared/ColumnChooser.tsx'
import DayGroupHeader from '../shared/DayGroupHeader.tsx'
import { customerDisplayName } from '../../utils/customerIdentity.ts'
import CopyableId from '../shared/CopyableId.tsx'
import { useColumnPreferences } from '../shared/useColumnPreferences.ts'
import type { TableColumnDef } from '../shared/columnPreferences.ts'
import { ReturnLegacyLockTag } from './ReturnLegacyConvert.tsx'
import { ReturnPartyLink, ReturnReceiptLink } from './ReturnLinks.tsx'
import { returnTypeName } from './returnNames.ts'
import Repeat from 'lucide-react/dist/esm/icons/repeat.js'

// Optional (toggleable) large-screen columns for the returns list. Stable
// module-level identity so useColumnPreferences doesn't churn; labels are
// translated at render for the chooser only. Status (default on) fills the
// audit gap where the returns list had no status column.
const RETURN_OPTIONAL_COLUMNS: TableColumnDef[] = [
  { key: 'status', label: 'Status' },
  // N13: branch shown consistently with the sales list's branch column
  // (default-visible), closing the gap where returns had no branch at all.
  { key: 'branch', label: 'Branch' },
  { key: 'cashier', label: 'Cashier', defaultVisible: false },
]

const deferredMobileCardStyle: CSSProperties = {
  contentVisibility: 'auto',
  containIntrinsicSize: '128px',
}

const deferredDesktopRowStyle: CSSProperties = {
  contentVisibility: 'auto',
  containIntrinsicSize: '56px',
}

type TranslateFn = (key: string, fallbackEn?: string, fallbackKm?: string) => string
type BasicTranslateFn = (key: string) => string

interface ReturnRecord {
  id: number | string
  return_number?: string
  created_at?: string
  receipt_number?: string
  sale_id?: number | string | null
  replacement_sale_id?: number | string | null
  replacement_receipt_number?: string | null
  return_scope?: string
  supplier_settlement?: string
  return_type?: string
  supplier_name?: string
  customer_name?: string
  customer_is_anonymous?: number | boolean
  reason?: string
  status?: string
  sale_cancelled?: number | boolean | null
  cashier_name?: string
  branch_name?: string | null
  // Counted by the list read itself (routes/returns.ts DAMAGED_ITEM_COUNT_SQL)
  // so a damaged line is visible on the row -- the list shows one row per
  // return and never its items, so this used to require opening the return.
  damaged_item_count?: number
  /** 1 while an exchange's cancel stopped half-way (routes/returns.ts CANCEL_UNFINISHED_SQL). */
  cancel_unfinished?: number | boolean | null
  // 6.0.992: the old-format lock (a v0 return on a v1 sale) -- GET /api/returns carries the sale's version.
  money_precision_version?: number | string | null
  sale_money_precision_version?: number | string | null
}

/** The sale was cancelled after this return, so the return is listed but in no total. */
function SaleCancelledTag({ ret, tr }: { ret: ReturnRecord; tr: TranslateFn }) {
  if (!Number(ret.sale_cancelled)) return null
  return (
    <span data-tag="sale-cancelled" className="ml-1 inline-flex items-center whitespace-nowrap rounded border border-gray-300 bg-gray-100 px-1.5 py-0.5 text-[10px] font-semibold text-gray-600 dark:border-zinc-600 dark:bg-zinc-700 dark:text-gray-300">
      {tr('record_kind_cancelled', 'Sale cancelled')}
    </span>
  )
}

/** The new items of an exchange came back but its cancel was not finished: opening the return offers to finish it. */
function CancelUnfinishedTag({ ret, tr }: { ret: ReturnRecord; tr: TranslateFn }) {
  if (!Number(ret.cancel_unfinished)) return null
  return (
    <span data-tag="cancel-unfinished" className="ml-1 inline-flex items-center whitespace-nowrap rounded border border-red-300 bg-red-50 px-1.5 py-0.5 text-[10px] font-semibold text-red-700 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300">
      {tr('return_cancel_unfinished', 'Cancel not finished')}
    </span>
  )
}

interface ReturnGroup {
  id: string
  label: string
  ids: number[]
  items: ReturnRecord[]
}

interface ReturnSection {
  id: string
  label: string
  ids: number[]
  items: ReturnRecord[]
  groups: ReturnGroup[]
}

interface ReturnsListSurfaceProps {
  collapsedReturnSections: Set<string>
  filtered: ReturnRecord[]
  fmtTime: (value?: string) => string
  isSelectionScopeFullySelected: (ids: number[]) => boolean
  isSelectionScopePartiallySelected: (ids: number[]) => boolean
  loading: boolean
  normalizeScope: (scope?: string) => string
  renderAmount: (ret: ReturnRecord) => ReactNode
  /** Predicate: does this return count toward the refund money shown?
   * Cancelled returns are excluded from the refund figures, so they are
   * excluded from the day-group counts too — keeping the count reconciled
   * with the money (user, Aug 31: "count only what the money counts"). */
  isCountedReturn: (ret: ReturnRecord) => boolean
  returnSections: ReturnSection[]
  scope: string
  selectAllRef: RefObject<HTMLInputElement>
  selectedIds: Set<number>
  selectionEnabled: boolean
  // 11.1/11.2 (B6), same selection model as Products/Inventory/Sales:
  // checkboxes and the select column only exist while something IS
  // selected; enter select mode by long-pressing a row (click-and-hold
  // with a mouse). The desktop column-header checkbox is select-all.
  selectionModeActive: boolean
  getReturnLongPressState: (rowId: number) => LongPressState
  /** The return whose details are open. */
  openReturnId?: ReturnRecord['id']
  setDetailRet: (ret: ReturnRecord) => void
  /** 6.0.992: full Returns access updates a locked return's money details from its row (ReturnLegacyLockTag); absent = reason only. */
  onConvertLegacy?: (id: number) => void
  showReturnActionGroups: boolean
  SUPPLIER_SCOPE: string
  t: BasicTranslateFn
  toggleReturnSection: (sectionId: string) => void
  toggleSelected: (returnId: ReturnRecord['id']) => void
  toggleSelectAll: (selected: boolean) => void
  toggleSelectionScope: (ids: number[], selected: boolean) => void
  tr: TranslateFn
  visibleIds: number[]
}

function detectMobileViewport() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(max-width: 767px)').matches
}

function ReturnsDesktopSkeletonRows() {
  return Array.from({ length: 4 }).map((_, index) => (
    <tr key={`returns-desktop-skeleton-${index}`} className="animate-pulse">
      {/* Select column collapsed while loading (selection can't be active). */}
      <td className="px-0 py-3" />
      <td className="px-4 py-3"><div className="h-4 w-24 rounded bg-orange-100 dark:bg-orange-900/40" /></td>
      <td className="beside:hidden px-4 py-3"><div className="h-3 w-24 rounded bg-slate-200 dark:bg-slate-700" /></td>
      <td className="beside:hidden px-4 py-3"><div className="h-3 w-20 rounded bg-slate-200 dark:bg-slate-700" /></td>
      <td className="px-4 py-3"><div className="h-3 w-28 rounded bg-slate-200 dark:bg-slate-700" /></td>
      <td className="beside:hidden px-4 py-3"><div className="h-3 w-32 rounded bg-slate-200 dark:bg-slate-700" /></td>
      <td className="beside:hidden px-4 py-3"><div className="h-5 w-20 rounded-full bg-slate-200 dark:bg-slate-700" /></td>
      <td className="px-4 py-3"><div className="ml-auto h-4 w-16 rounded bg-slate-200 dark:bg-slate-700" /></td>
      <td className="beside:hidden px-2 py-3"><div className="ml-auto h-6 w-6 rounded bg-slate-200 dark:bg-slate-700" /></td>
    </tr>
  ))
}

function ReturnsMobileSkeletonCards() {
  return Array.from({ length: 3 }).map((_, index) => (
    <div key={`returns-mobile-skeleton-${index}`} className="card animate-pulse p-3">
      <div className="mb-3 flex items-center gap-2">
        <div className="h-3 w-20 rounded bg-slate-200 dark:bg-slate-700" />
      </div>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-2">
          <div className="h-4 w-24 rounded bg-orange-100 dark:bg-orange-900/40" />
          <div className="h-3 w-20 rounded bg-slate-200 dark:bg-slate-700" />
          <div className="h-3 w-32 rounded bg-slate-200 dark:bg-slate-700" />
          <div className="h-3 w-28 rounded bg-slate-200 dark:bg-slate-700" />
        </div>
        <div className="h-4 w-16 rounded bg-slate-200 dark:bg-slate-700" />
      </div>
    </div>
  ))
}

export default function ReturnsListSurface({
  collapsedReturnSections,
  filtered,
  fmtTime,
  isSelectionScopeFullySelected,
  isSelectionScopePartiallySelected,
  loading,
  normalizeScope,
  renderAmount,
  isCountedReturn,
  returnSections,
  scope,
  selectAllRef,
  selectedIds,
  selectionEnabled,
  selectionModeActive,
  getReturnLongPressState,
  openReturnId,
  setDetailRet,
  onConvertLegacy,
  showReturnActionGroups,
  SUPPLIER_SCOPE,
  t,
  toggleReturnSection,
  toggleSelected,
  toggleSelectAll,
  toggleSelectionScope,
  tr,
  visibleIds,
}: ReturnsListSurfaceProps) {
  let desktopRenderedRowCount = 0
  const [isMobileViewport, setIsMobileViewport] = useState(() => detectMobileViewport())
  // 11.1: the checkbox column only takes space in select mode.
  const selectCellPad = selectionModeActive ? 'px-3' : 'px-0'
  const cols = useColumnPreferences('returns', RETURN_OPTIONAL_COLUMNS)
  // The column chooser belongs in the actual table header, not in a detached
  // strip above it. Keep an aligned trailing cell for every body state.
  const columnCount = 9 + cols.visibleCount
  const chooserColumns = RETURN_OPTIONAL_COLUMNS.map((column) => ({ ...column, label: tr(column.key, column.label) }))

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const media = window.matchMedia('(max-width: 767px)')
    const apply = () => setIsMobileViewport(media.matches)
    apply()
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', apply)
      return () => media.removeEventListener('change', apply)
    }
    media.addListener(apply)
    return () => media.removeListener(apply)
  }, [])

  return (
    <>
      {!isMobileViewport ? (
      <div className="desktop-dense-only dense-data-shell">
        <div className="overflow-x-auto">
          <table className="dense-data-table min-w-[720px] beside-table">
            {/* Only beside open details: the columns that stay, then those that are hidden. */}
            <colgroup className="hidden beside:table-column-group"><col className={selectionModeActive ? 'w-10' : '!w-0'} /><col className="w-[6.5rem]" /><col />{cols.isVisible('status') ? <col className="w-[6rem]" /> : null}<col className="w-[5rem]" /><HiddenColumns count={columnCount - (cols.isVisible('status') ? 5 : 4)} /></colgroup>
            <thead className="sticky top-0 z-10">
              <tr>
                <th className={`${selectionModeActive ? 'w-10' : 'w-0'} ${selectCellPad} py-3`}>
                  {selectionModeActive ? (
                    <input
                      ref={selectAllRef}
                      type="checkbox"
                      className="h-4 w-4 rounded"
                      checked={visibleIds.length > 0 && selectedIds.size === visibleIds.length}
                      onChange={(event) => toggleSelectAll(event.target.checked)}
                      aria-label={t('select_all')}
                    />
                  ) : null}
                </th>
                <th className="w-[6.5rem] xl:w-[10.5rem] px-4 py-3 text-left font-semibold text-gray-600 dark:text-gray-400">{tr('return_number', 'Return #')}</th>
                <th className="beside:hidden w-14 px-4 py-3 text-left font-semibold text-gray-600 dark:text-gray-400">{tr('time', 'Time')}</th>
                <th className="beside:hidden px-4 py-3 text-left font-semibold text-gray-600 dark:text-gray-400">{tr('reference', 'Reference')}</th>
                <th className="px-4 py-3 text-left font-semibold text-gray-600 dark:text-gray-400">{scope === SUPPLIER_SCOPE ? tr('supplier', 'Supplier') : tr('customer', 'Customer')}</th>
                <th className="beside:hidden px-4 py-3 text-left font-semibold text-gray-600 dark:text-gray-400">{tr('reason', 'Reason')}</th>
                <th className="beside:hidden px-4 py-3 text-left font-semibold text-gray-600 dark:text-gray-400">{tr('type', 'Type')}</th>
                {cols.isVisible('status') ? <th className="w-24 px-4 py-3 text-left font-semibold text-gray-600 dark:text-gray-400">{tr('status', 'Status')}</th> : null}
                {cols.isVisible('branch') ? <th className="beside:hidden px-4 py-3 text-left font-semibold text-gray-600 dark:text-gray-400">{tr('branch', 'Branch')}</th> : null}
                {cols.isVisible('cashier') ? <th className="beside:hidden px-4 py-3 text-left font-semibold text-gray-600 dark:text-gray-400">{tr('cashier', 'Cashier')}</th> : null}
                <th className="w-24 px-4 py-3 !text-right font-semibold text-gray-600 dark:text-gray-400">{tr('amount', 'Amount')}</th>
                <th className="beside:hidden w-10 px-2 py-2 text-right"><ColumnChooser columns={chooserColumns} isVisible={cols.isVisible} toggle={cols.toggle} reset={cols.reset} label={tr('columns', 'Columns')} resetLabel={tr('reset', 'Reset')} /></th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <ReturnsDesktopSkeletonRows />
              ) : filtered.length === 0 ? (
                <tr><td colSpan={columnCount} className="py-10 text-center text-gray-400"><Sentences text={tr('no_returns_found', 'No returns found.')} /></td></tr>
              ) : returnSections.map((section) => {
                const isCollapsed = collapsedReturnSections.has(section.id)
                // Money-counting count (cancelled returns excluded), so the
                // per-day counts reconcile with the refund figures.
                const countedCount = section.items.filter(isCountedReturn).length
                return (
                  <Fragment key={section.id}>
                    <tr className="bg-slate-100/90 dark:bg-slate-800/80">
                      <td colSpan={columnCount} className="px-4 py-2">
                        <DayGroupHeader
                          label={section.label}
                          count={countedCount}
                          collapsed={isCollapsed}
                          onToggle={() => toggleReturnSection(section.id)}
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
                        {showReturnActionGroups ? (
                          <tr className="bg-slate-50/80 dark:bg-slate-900/30">
                            <td colSpan={columnCount} className="px-6 py-2">
                              <div className="flex flex-wrap items-center gap-3 text-xs">
                                <label className="inline-flex items-center gap-2 font-medium text-slate-600 dark:text-slate-300">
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
                                </label>
                                <span className="text-slate-400">{group.items.length}</span>
                              </div>
                            </td>
                          </tr>
                        ) : null}
                        {group.items.map((ret) => {
                          const desktopRowIndex = desktopRenderedRowCount
                          desktopRenderedRowCount += 1
                          const retScope = normalizeScope(ret.return_scope)
                          const typeLabel = returnTypeName(ret, tr)
                          const rowSelected = selectedIds.has(Number(ret.id))
                          // Same long-press-to-select-mode pattern as Products/
                          // Inventory/Sales rows.
                          const rowLongPressState = getReturnLongPressState(Number(ret.id))
                          const longPress = createLongPressHandlers(rowLongPressState, {
                            disabled: selectionModeActive,
                            onLongPress: selectionEnabled ? () => toggleSelected(ret.id) : undefined,
                            onClick: (target) => surfacePress(target, () => setDetailRet(ret)),
                          })
                          const handleRowClick = () => {
                            if (consumeLongPressClick(rowLongPressState)) return
                            toggleSelected(ret.id)
                          }
                          return (
                            <tr
                              key={ret.id}
                              aria-current={openReturnId === ret.id ? 'true' : undefined}
                              className={`table-row cursor-pointer select-none hover:bg-orange-50 dark:hover:bg-orange-900/10 ${rowSelected ? 'bg-orange-50 dark:bg-orange-900/20' : ''}`}
                              data-clickable="true"
                              tabIndex={0}
                              style={desktopRowIndex >= 12 ? deferredDesktopRowStyle : undefined}
                              onClick={selectionModeActive ? handleRowClick : undefined}
                              onKeyDown={(event) => {
                                // A link or a copy target inside the row answers its own keys.
                                if (event.target !== event.currentTarget) return
                                if (event.key !== 'Enter' && event.key !== ' ') return
                                event.preventDefault()
                                if (selectionModeActive) handleRowClick()
                                else setDetailRet(ret)
                              }}
                              {...(selectionModeActive ? {} : longPress)}
                            >
                              <td className={`${selectCellPad} py-2.5`} onClick={(event) => event.stopPropagation()}>
                                {selectionModeActive ? (
                                <input
                                  type="checkbox"
                                  className="h-4 w-4 rounded"
                                  checked={rowSelected}
                                  onChange={() => toggleSelected(ret.id)}
                                  aria-label={`${t('select')} ${ret.return_number}`}
                                />
                                ) : null}
                              </td>
                              <td className="dense-id font-medium text-gray-900 dark:text-white">
                                <CopyableId
                                  value={ret.return_number || ''}
                                  copyLabel={tr('copy_return_id', 'Copy return ID')}
                                  copiedLabel={tr('copied', 'Copied')}
                                  valueClassName="font-mono text-xs font-semibold text-gray-900 xl:text-sm beside:!text-xs beside:!break-normal dark:text-white"
                                />
                                {(ret.damaged_item_count || 0) > 0 ? (
                                  <span
                                    data-tag="damaged"
                                    title={tr('stock_action_damaged_hint', 'Tracked as damaged stock tied to this return — kept out of sellable stock.')}
                                    className="ml-1 inline-flex items-center rounded-md border border-orange-300 bg-orange-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-orange-700 dark:border-orange-700 dark:bg-orange-900/40 dark:text-orange-300"
                                  >
                                    {ret.damaged_item_count} {tr('damaged_items_tag', 'damaged')}
                                  </span>
                                ) : null}
                                <span className="hidden beside:block text-[11px] font-normal text-gray-500">{fmtTime(ret.created_at)}</span>
                                <SaleCancelledTag ret={ret} tr={tr} />
                                <CancelUnfinishedTag ret={ret} tr={tr} />
                                <ReturnLegacyLockTag ret={ret} onConvert={onConvertLegacy} />
                              </td>
                              <td className="beside:hidden whitespace-nowrap text-gray-500">{fmtTime(ret.created_at)}</td>
                              <td className="beside:hidden">
                                <div className="detail-scroll-text dense-id">
                                  {ret.receipt_number
                                    ? <ReturnReceiptLink saleId={ret.sale_id} receipt={ret.receipt_number} tr={tr} plain={selectionModeActive} />
                                    : <span className="text-xs text-gray-400">{tr('manual_return', 'Manual')}</span>}
                                </div>
                                {ret.replacement_receipt_number ? (
                                  <div className="detail-scroll-text dense-id flex items-center gap-1" title={tr('replacement_sale_receipt', 'Replacement Sale Receipt')}>
                                    <Repeat className="h-3 w-3 shrink-0 text-emerald-600" aria-hidden="true" />
                                    <ReturnReceiptLink saleId={ret.replacement_sale_id} receipt={ret.replacement_receipt_number} tr={tr} plain={selectionModeActive} />
                                  </div>
                                ) : null}
                              </td>
                              <td className="text-gray-700 dark:text-gray-300"><span className="detail-scroll-text"><ReturnPartyLink ret={ret} supplier={retScope === SUPPLIER_SCOPE} tr={tr} plain={selectionModeActive} /></span></td>
                              <td className="beside:hidden text-gray-700 dark:text-gray-300"><span className="detail-scroll-text">{returnReasonWords(ret.reason || '-', tr)}</span></td>
                              <td className="beside:hidden">
                                <span className="detail-scroll-text !w-fit rounded-md bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700 dark:bg-zinc-700 dark:text-gray-200">{typeLabel}</span>
                              </td>
                              {cols.isVisible('status') ? (
                                <td>
                                  <span className={`detail-scroll-text !w-fit rounded-md px-2 py-0.5 text-xs font-medium ${(ret.status || 'completed') === 'cancelled' ? 'bg-gray-100 text-gray-500 dark:bg-zinc-700 dark:text-gray-400' : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'}`}>{tr(`status_${ret.status || 'completed'}`, ret.status || 'completed')}</span>
                                </td>
                              ) : null}
                              {cols.isVisible('branch') ? (
                                <td className="beside:hidden text-gray-500 dark:text-gray-400"><span className="detail-scroll-text">{ret.branch_name || '-'}</span></td>
                              ) : null}
                              {cols.isVisible('cashier') ? (
                                <td className="beside:hidden text-gray-500 dark:text-gray-400"><span className="detail-scroll-text">{ret.cashier_name || '-'}</span></td>
                              ) : null}
                              <td className="text-right">{renderAmount(ret)}</td>
                              <td className="beside:hidden w-10 px-2 py-2" aria-hidden="true" />
                            </tr>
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
      </div>
      ) : null}

      {isMobileViewport ? (
      <div className="mobile-cards-only space-y-2">
        {loading ? (
          <ReturnsMobileSkeletonCards />
        ) : filtered.length === 0 ? (
          <div className="py-10 text-center text-gray-400"><Sentences text={tr('no_returns_found', 'No returns found.')} /></div>
        ) : returnSections.map((section) => {
          const isCollapsed = collapsedReturnSections.has(section.id)
          const countedCount = section.items.filter(isCountedReturn).length
          return (
            <div key={section.id} className="space-y-2">
              <div className="rounded-xl bg-slate-100 px-3 py-2 dark:bg-slate-800/70">
                <DayGroupHeader
                  label={section.label}
                  count={countedCount}
                  collapsed={isCollapsed}
                  onToggle={() => toggleReturnSection(section.id)}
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
                  {showReturnActionGroups ? (
                    <div className="px-2 text-xs font-medium text-slate-500 dark:text-slate-400">
                      <label className="inline-flex items-center gap-2">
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
                      </label>
                    </div>
                  ) : null}
                  {group.items.map((ret, index) => {
                    const retScope = normalizeScope(ret.return_scope)
                    const cardSelected = selectedIds.has(Number(ret.id))
                    // Mobile mirror of the desktop rows' long-press pattern
                    // (one shared per-return state slot; only one layout is
                    // interactive at a given viewport width).
                    const cardLongPressState = getReturnLongPressState(Number(ret.id))
                    const cardLongPress = createLongPressHandlers(cardLongPressState, {
                      disabled: selectionModeActive,
                      onLongPress: selectionEnabled ? () => toggleSelected(ret.id) : undefined,
                      onClick: (target) => surfacePress(target, () => setDetailRet(ret)),
                    })
                    const handleCardClick = () => {
                      if (consumeLongPressClick(cardLongPressState)) return
                      toggleSelected(ret.id)
                    }
                    return (
                      <div
                        key={ret.id}
                        data-clickable="true"
                        className={`card cursor-pointer select-none p-3 ${cardSelected ? 'ring-1 ring-orange-300 bg-orange-50/60 dark:ring-orange-700 dark:bg-orange-900/20' : ''}`}
                        style={index >= 8 ? deferredMobileCardStyle : undefined}
                        onClick={selectionModeActive ? handleCardClick : undefined}
                        {...(selectionModeActive ? {} : cardLongPress)}
                      >
                        {selectionModeActive ? (
                        <div className="mb-2 flex items-center gap-2" onClick={(event) => event.stopPropagation()}>
                          <input
                            type="checkbox"
                            className="h-4 w-4 rounded"
                            checked={cardSelected}
                            onChange={() => toggleSelected(ret.id)}
                            aria-label={`${t('select')} ${ret.return_number}`}
                          />
                        </div>
                        ) : null}
                        <div className="flex min-w-0 items-center justify-between gap-2">
                          <div data-return-primary-meta className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-xs text-gray-500 dark:text-gray-400">
                            <span className="shrink-0 tabular-nums">{fmtTime(ret.created_at)}</span>
                            <span aria-hidden="true" className="shrink-0">·</span>
                            <CopyableId
                              value={ret.return_number || ''}
                              copyLabel={tr('copy_return_id', 'Copy return ID')}
                              copiedLabel={tr('copied', 'Copied')}
                              className="max-w-[42%] shrink"
                              valueClassName="font-mono text-sm font-semibold text-gray-900 dark:text-white"
                            />
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                              {(ret.damaged_item_count || 0) > 0 ? (
                                <span
                                  data-tag="damaged"
                                    title={tr('stock_action_damaged_hint', 'Tracked as damaged stock tied to this return — kept out of sellable stock.')}
                                  className="inline-flex items-center rounded-md border border-orange-300 bg-orange-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-orange-700 dark:border-orange-700 dark:bg-orange-900/40 dark:text-orange-300"
                                >
                                  {ret.damaged_item_count} {tr('damaged_items_tag', 'damaged')}
                                </span>
                              ) : null}
                              <SaleCancelledTag ret={ret} tr={tr} />
                              <CancelUnfinishedTag ret={ret} tr={tr} />
                              <ReturnLegacyLockTag ret={ret} onConvert={onConvertLegacy} />
                            {renderAmount(ret)}
                          </div>
                        </div>
                        {ret.receipt_number || ret.replacement_receipt_number ? (
                          <div data-return-receipt-meta className="relative mt-1 flex min-w-0 flex-nowrap items-center gap-2 overflow-x-auto overscroll-x-contain whitespace-nowrap text-xs text-gray-500 dark:text-gray-400 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                            <span className="shrink-0"><ReturnReceiptLink saleId={ret.sale_id} receipt={ret.receipt_number} tr={tr} className="inline-block py-2" plain={selectionModeActive} /></span>
                            {ret.replacement_receipt_number ? (
                              <span className="flex shrink-0 items-center gap-1" title={tr('replacement_sale_receipt', 'Replacement Sale Receipt')}>
                                <Repeat className="h-3 w-3 shrink-0 text-emerald-600" aria-hidden="true" />
                                <ReturnReceiptLink saleId={ret.replacement_sale_id} receipt={ret.replacement_receipt_number} tr={tr} className="inline-block py-2" plain={selectionModeActive} />
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                        {/* The padding gives the name a 40px touch height; the margins take it back, so the card is no taller. */}
                        <div data-return-secondary-meta className="-mb-3 -mt-2 py-3 flex min-w-0 flex-nowrap items-center gap-1.5 overflow-x-auto overscroll-x-contain whitespace-nowrap text-xs text-gray-500 dark:text-gray-400 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                          <span className="shrink-0" aria-label={`${tr('cashier', 'Cashier')}: ${ret.cashier_name || '-'}`}>{ret.cashier_name || '-'}</span>
                          <span aria-hidden="true" className="shrink-0">·</span>
                          <span className="shrink-0" aria-label={`${tr('branch', 'Branch')}: ${ret.branch_name || '-'}`}>{ret.branch_name || '-'}</span>
                          <span aria-hidden="true" className="shrink-0">·</span>
                          <span className="shrink-0" aria-label={`${retScope === SUPPLIER_SCOPE ? tr('supplier', 'Supplier') : tr('customer', 'Customer')}: ${retScope === SUPPLIER_SCOPE ? supplierDisplay(ret.supplier_name, tr) : customerDisplayName(ret, tr('walk_in', 'General'))}`}><ReturnPartyLink ret={ret} supplier={retScope === SUPPLIER_SCOPE} tr={tr} plain={selectionModeActive} className="py-3" /></span>
                          <span aria-hidden="true" className="shrink-0">·</span>
                          <span className="shrink-0" aria-label={`${tr('reason', 'Reason')}: ${returnReasonWords(ret.reason || '-', tr)}`}>{returnReasonWords(ret.reason || '-', tr)}</span>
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
      ) : null}
    </>
  )
}
