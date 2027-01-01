import { canViewAcquisitionCosts } from '../../utils/acquisitionCostAccess.ts'
import { useEffect, useState } from 'react'
import { ReturnPartyLink, ReturnReceiptLink } from './ReturnLinks.tsx'
import { returnTypeName } from './returnNames.ts'
import { returnReasonWords } from './helpers/returnReasonPresets.ts'
import Pencil from 'lucide-react/dist/esm/icons/pencil.js'
import Repeat from 'lucide-react/dist/esm/icons/repeat.js'
import { useApp as useAppHook } from '../../AppContext.tsx'
import { fmtTime } from '../../utils/formatters.ts'
import CopyableId from '../shared/CopyableId.tsx'
import MinimizeButton from '../shared/MinimizeButton.tsx'
import Modal from '../shared/Modal.tsx'
import RecordsEntryButton from '../shared/RecordsEntryButton.tsx'
import { DetailRow, DetailRowGroup, MoneyRow } from '../shared/DetailRows.tsx'
import { getReturn as fetchReturnDetail, getReturnRecords as fetchReturnRecords } from '../../api/returnsReadTransport.ts'
import { normalizeStockAction, stockActionOption, wentBackToDamagedStock } from './helpers/returnOptions.ts'
import StockActionIcon from './StockActionIcon.tsx'
import { refundPartAmount, storedRefundParts } from './helpers/refundPartsText.ts'

const CUSTOMER_SCOPE = 'customer'
const SUPPLIER_SCOPE = 'supplier'

type ReturnScope = typeof CUSTOMER_SCOPE | typeof SUPPLIER_SCOPE

interface ReturnLineItem {
  id?: string | number | null
  product_id?: string | number | null
  product_name?: string | null
  quantity?: number | string | null
  total_usd?: number | string | null
  total_khr?: number | string | null
  stock_action?: string | null
  return_to_stock?: boolean | number | null
}

interface ReplacementLineItem {
  id?: string | number | null
  product_name?: string | null
  quantity?: number | string | null
  total_usd?: number | string | null
  total_khr?: number | string | null
}

interface ReturnDetail {
  id?: number | string | null
  return_number?: string | null
  created_at?: string | Date | null
  items?: ReturnLineItem[] | null
  return_scope?: string | null
  supplier_settlement?: string | null
  return_type?: string | null
  receipt_number?: string | null
  sale_id?: number | string | null
  replacement_sale_id?: number | string | null
  replacement_receipt_number?: string | null
  supplier_name?: string | null
  customer_name?: string | null
  customer_is_anonymous?: number | boolean
  branch_name?: string | null
  cashier_name?: string | null
  reason?: string | null
  notes?: string | null
  supplier_compensation_usd?: number | string | null
  supplier_loss_usd?: number | string | null
  supplier_compensation_khr?: number | string | null
  supplier_loss_khr?: number | string | null
  total_refund_usd?: number | string | null
  total_refund_khr?: number | string | null
  owed_reduction_usd?: number | string | null
  refund_payments?: string | null
  replacement_items?: ReplacementLineItem[] | null
  settlement_mode?: string | null
  settlement_diff_usd?: number | string | null
  settlement_diff_khr?: number | string | null
  /** 1 while the cancel of this exchange stopped half-way: its new items are back, the return still stands. */
  cancel_unfinished?: number | boolean | null
  replacement_outstanding?: unknown
}

interface ReturnDetailModalProps {
  ret?: ReturnDetail | null
  onClose: () => void
  onMinimize: () => void
  onEdit?: () => void
  /** Opens the cancel of this return again; absent for someone who may not cancel returns. */
  onFinishCancel?: () => void
  // The return's records -- who changed it, when, from what to what. A READ,
  // exactly like the sale's: it is not gated on the edit permission, because
  // hiding the trail from the people who reconcile the books is the opposite
  // of what it is for. Anyone who can open this modal can open its records.
  onOpenRecords?: () => void
  fmtUSD: (value: number | string) => string
  fmtKHR: (value: number | string) => string
}

const useApp = useAppHook as () => {
  user?: Parameters<typeof canViewAcquisitionCosts>[0]
  t?: (key: string) => string | undefined
}

function normalizeScope(value: unknown): ReturnScope {
  return value === SUPPLIER_SCOPE ? SUPPLIER_SCOPE : CUSTOMER_SCOPE
}

function coerceMoney(value: number | string | null | undefined): number | string {
  return value || 0
}

function isPositiveMoney(value: number | string | null | undefined): boolean {
  return Number(value || 0) > 0
}

export default function ReturnDetailModal({ ret, onClose, onMinimize, onEdit, onFinishCancel, onOpenRecords, fmtUSD, fmtKHR }: ReturnDetailModalProps) {
  const { t, user } = useApp()
  const canViewCosts = canViewAcquisitionCosts(user)
  const tr = (key: string, fallback: string): string => {
    const value = t?.(key)
    return value && value !== key ? value : fallback
  }

  const supplierMoney = (value: unknown, currency: 'usd' | 'khr'): string => value == null || String(value).trim() === '' || !Number.isFinite(Number(value)) ? tr('unknown', 'Unknown') : currency === 'usd' ? `$${Number(value).toLocaleString(undefined, { maximumFractionDigits: 4 })}` : `${Number(value).toLocaleString(undefined, { maximumFractionDigits: 4 })}៛`

  // The Returns list read deliberately does not carry items -- one row per
  // return, no per-line fan-out (see routes/returns.ts GET /'s includeItems
  // gate). So the row this modal is handed has none, and every return opened
  // from the list read "Items (0)" with no lines and no replacement block.
  // Fetch them here, once per return, the same way the edit path already
  // does: the prop stays authoritative whenever it does carry them.
  const [fetched, setFetched] = useState<{ items: ReturnLineItem[]; replacement_items: ReplacementLineItem[] } | null>(null)
  const returnId = ret?.id ?? null
  const propItems = Array.isArray(ret?.items) && ret.items.length ? ret.items : null
  const needsFetch = returnId != null && !propItems
  useEffect(() => {
    if (!needsFetch || returnId == null) { setFetched(null); return }
    let alive = true
    setFetched(null)
    void (async () => {
      try {
        const detail = await fetchReturnDetail(returnId) as { items?: ReturnLineItem[] | null; replacement_items?: ReplacementLineItem[] | null } | null
        if (!alive || !detail) return
        setFetched({
          items: Array.isArray(detail.items) ? detail.items : [],
          replacement_items: Array.isArray(detail.replacement_items) ? detail.replacement_items : [],
        })
      } catch {
        // A failed line fetch must not blank a return the operator can already
        // read: the header keeps rendering what the list row carried.
      }
    })()
    return () => { alive = false }
  }, [needsFetch, returnId])

  // "one line called Records with total records" (owner, Sep 6 2026) -- the
  // total, not a bare link. The sale gets its count from the list payload
  // (records_count on every row); a return's history is a union of four
  // sources, so counting it per row in the list read would mean four extra
  // queries for every return on the page. It is read here instead, once, for
  // the ONE return that is open -- and through the same cached transport key
  // the float uses, so pressing Records does not fetch it a second time.
  const [recordsCount, setRecordsCount] = useState<number | null>(null)
  const wantsRecords = !!onOpenRecords && returnId != null
  useEffect(() => {
    if (!wantsRecords || returnId == null) { setRecordsCount(null); return }
    let alive = true
    setRecordsCount(null)
    void (async () => {
      try {
        const payload = await fetchReturnRecords(returnId) as { records?: unknown[] } | null
        if (!alive) return
        setRecordsCount(Array.isArray(payload?.records) ? payload.records.length : null)
      } catch {
        // A failed count leaves the placeholder, never a zero: "0 records" is a
        // claim that nobody ever touched this return.
      }
    })()
    return () => { alive = false }
  }, [wantsRecords, returnId])

  if (!ret) return null
  const items = propItems && propItems.length ? propItems : (fetched?.items || [])
  const replacementItems = Array.isArray(ret.replacement_items) && ret.replacement_items.length
    ? ret.replacement_items
    : (fetched?.replacement_items || [])
  const scope = normalizeScope(ret.return_scope)
  const isSupplier = scope === SUPPLIER_SCOPE
  const refundParts = storedRefundParts(ret.refund_payments)

  const typeLabel = returnTypeName(ret, tr)

  return (
    <Modal
      title={(
        <span className="block min-w-0" data-return-detail-header>
          <CopyableId
            value={ret.return_number || ''}
            copyLabel={tr('copy_return_id', 'Copy return ID')}
            copiedLabel={tr('copied', 'Copied')}
            className="max-w-full"
            valueClassName="font-mono text-base font-bold text-gray-900 dark:text-white"
          />
          <span className="block text-xs font-normal leading-relaxed text-gray-400">{fmtTime(ret.created_at)}</span>
        </span>
      )}
      onClose={onClose}
      beside
      unsavedChanges="read-only"
      headerExtra={(
        <>
          {/* The record's actions live in the header (SALES-UI C2): a detail with no
              footer. This replaces the Sep 4 2026 end-of-page placement; X stays the
              shared Modal's one close. */}
          {onOpenRecords ? (
            <RecordsEntryButton data-return-records-action="" label={tr('records_open_record', 'Show who changed this record')} count={recordsCount} onClick={onOpenRecords} />
          ) : null}
          {onEdit ? (
            <button type="button" onClick={onEdit} aria-label={tr('edit', 'Edit')} title={tr('edit', 'Edit')} className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100 hover:text-gray-700 dark:text-gray-300 dark:hover:bg-gray-700"><Pencil className="h-4 w-4" aria-hidden="true" /></button>
          ) : null}
          <MinimizeButton onMinimize={onMinimize} tr={tr} />
        </>
      )}
    >
      {/* Same rhythm as the sale detail (fx/sale-detail-rows, Sep 3 2026):
          label/value ROWS through the shared DetailRow, and the money
          summary as MoneyRows inside the items table so the refund lands in
          the same right-aligned column as the line amounts. This modal had
          the identical defects -- stacked label-above-value blocks and a
          bare unlabelled KHR line under the refund total -- and fixing only
          the sale would have left the two record details disagreeing. */}
      <div className="space-y-4">
        {Number(ret.cancel_unfinished) ? (
          <div role="alert" data-return-cancel-unfinished="" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300">
            <span className="min-w-0">
              <span className="block font-semibold">{tr('return_cancel_unfinished', 'Cancel not finished')}</span>
              {/* Null: none of them is with the customer any more. */}
              {ret.replacement_outstanding === null ? tr('return_cancel_unfinished_detail', 'Replacement items of this exchange are already returned.')
                : tr('return_cancel_unfinished_some', 'Some replacement items of this exchange are already returned.')}
            </span>
            {onFinishCancel ? <button type="button" className="btn-danger shrink-0 text-sm" onClick={onFinishCancel}>{tr('return_cancel_finish', 'Finish cancel')}</button> : null}
          </div>
        ) : null}
        <div className="rounded-xl border border-gray-200 p-3 dark:border-gray-700">
          <DetailRowGroup>
            <DetailRow
              label={tr('scope', 'Scope')}
              value={isSupplier ? tr('supplier_returns', 'Supplier Return') : tr('customer_returns', 'Customer Return')}
            />
            <DetailRow label={tr('type', 'Type')} value={typeLabel} />
            {ret.receipt_number ? (
              <DetailRow label={tr('original_receipt', 'Original Receipt')}>
                <ReturnReceiptLink saleId={ret.sale_id} receipt={ret.receipt_number} tr={tr} onLeave={onClose} className="text-sm" copy />
              </DetailRow>
            ) : null}
            {ret.replacement_receipt_number ? (
              <DetailRow label={tr('replacement_sale_receipt', 'Replacement Sale Receipt')}>
                <ReturnReceiptLink saleId={ret.replacement_sale_id} receipt={ret.replacement_receipt_number} tr={tr} onLeave={onClose} className="text-sm font-semibold" copy />
              </DetailRow>
            ) : null}
            <DetailRow label={isSupplier ? tr('supplier', 'Supplier') : tr('customer', 'Customer')}>
              <ReturnPartyLink ret={ret} supplier={isSupplier} tr={tr} onLeave={onClose} />
            </DetailRow>
            <DetailRow label={tr('branch', 'Branch')} value={ret.branch_name || '-'} />
            <DetailRow label={tr('cashier', 'Cashier')} value={ret.cashier_name || '-'} />
            <DetailRow label={tr('reason', 'Reason')} value={returnReasonWords(ret.reason || '-', tr)} />
            <DetailRow label={tr('notes', 'Notes')} value={ret.notes} />
          </DetailRowGroup>
        </div>

        <section className="rounded-xl border border-gray-200 p-3 dark:border-gray-700">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
            {tr('items', 'Items')} ({items.length})
          </div>
          <div className="overflow-x-auto">
            <table className="list-table w-full text-sm">
              <thead>
                <tr>
                  <th className="px-1.5 py-1.5 text-left sm:px-2">{tr('product', 'Product')}</th>
                  <th className="px-1.5 py-1.5 text-right sm:px-2">{tr('qty_short', 'Qty')}</th>
                  {!isSupplier || canViewCosts ? <th className="px-1.5 py-1.5 text-right sm:px-2">{tr('line_total', 'Line total')}</th> : null}
                </tr>
              </thead>
              <tbody>
                {items.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="px-2 py-3 text-sm text-gray-400">{tr('no_item_details', 'No item details available.')}</td>
                  </tr>
                ) : items.map((item, index) => (
                  <tr key={`${item.id || item.product_id || 'item'}-${index}`}>
                    <td className="px-1.5 py-1.5 align-top sm:px-2">
                      {/* Damaged is a TAG on the line, next to the name -- the
                          product itself is never renamed to say so, so the name
                          here is the catalog name and the chip carries the
                          state. It sits beside the name rather than only in the
                          meta line below, where it read as one more attribute
                          instead of the flag that keeps the units out of
                          sellable stock. */}
                      <div className="flex flex-wrap items-center gap-1.5">
                        <CopyableId
                          value={item.product_name || '-'}
                          copyLabel={`${tr('copy', 'Copy')} ${tr('product', 'Product')}`}
                          copiedLabel={tr('copied', 'Copied')}
                          className="max-w-full"
                          valueClassName="break-words font-medium text-gray-800 dark:text-gray-200"
                        />
                        {!isSupplier && normalizeStockAction({ stock_action: item.stock_action, return_to_stock: item.return_to_stock !== 0 && item.return_to_stock !== false }) === 'damaged' ? (
                          <span
                            data-tag="damaged"
                            title={tr('stock_action_damaged_hint', 'Tracked as damaged stock tied to this return — kept out of sellable stock.')}
                            className="inline-flex flex-shrink-0 items-center gap-1 rounded-md border border-orange-300 bg-orange-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-orange-700 dark:border-orange-700 dark:bg-orange-900/40 dark:text-orange-300"
                          >
                            <StockActionIcon action="damaged" /> {tr('stock_action_damaged', 'Damaged')}
                          </span>
                        ) : null}
                      </div>
                      {!isSupplier ? (() => {
                        const option = stockActionOption(normalizeStockAction({ stock_action: item.stock_action, return_to_stock: item.return_to_stock !== 0 && item.return_to_stock !== false }), wentBackToDamagedStock(item))
                        return <div className="flex items-center gap-1 text-[11px] text-gray-400"><StockActionIcon action={option.value} /> {tr(option.labelKey, option.labelEn)}</div>
                      })() : null}
                    </td>
                    <td className="whitespace-nowrap px-1.5 py-1.5 text-right align-top sm:px-2 tabular-nums text-gray-700 dark:text-gray-200">{item.quantity || 0}</td>
                    {!isSupplier || canViewCosts ? <td className="whitespace-nowrap px-1.5 py-1.5 text-right align-top sm:px-2 font-semibold tabular-nums text-gray-900 dark:text-white">
                      {isSupplier ? supplierMoney(item.total_usd, 'usd') : fmtUSD(coerceMoney(item.total_usd))}
                      {isSupplier ? <div className="text-[11px] font-normal text-gray-400">{supplierMoney(item.total_khr, 'khr')}</div> : isPositiveMoney(item.total_khr) ? <div className="text-[11px] font-normal text-gray-400">{fmtKHR(coerceMoney(item.total_khr))}</div> : null}
                    </td> : null}
                  </tr>
                ))}
              </tbody>
              <tfoot className="border-t border-gray-200 dark:border-gray-700">
                {isSupplier ? (canViewCosts ? (
                  <>
                    <MoneyRow
                      labelSpan={2}
                      tone="credit"
                      label={tr('supplier_compensation', 'Supplier compensation')}
                      amount={supplierMoney(ret.supplier_compensation_usd, 'usd')}
                      sub={supplierMoney(ret.supplier_compensation_khr, 'khr')}
                    />
                    <MoneyRow
                      labelSpan={2}
                      tone="discount"
                      label={tr('business_loss', 'Business loss')}
                      amount={supplierMoney(ret.supplier_loss_usd, 'usd')}
                      sub={supplierMoney(ret.supplier_loss_khr, 'khr')}
                    />
                  </>
                ) : null) : (
                  <>
                    <MoneyRow
                      labelSpan={2}
                      strong
                      label={tr('total_refunded', 'Total Refunded')}
                      amount={fmtUSD(coerceMoney(ret.total_refund_usd))}
                      sub={isPositiveMoney(ret.total_refund_khr) ? fmtKHR(coerceMoney(ret.total_refund_khr)) : null}
                    />
                    {refundParts && isPositiveMoney(ret.owed_reduction_usd) ? (
                      <MoneyRow labelSpan={2} label={tr('debt_lowered', 'Debt lowered')} amount={fmtUSD(coerceMoney(ret.owed_reduction_usd))} />
                    ) : null}
                    {refundParts?.map((part, index) => (
                      <MoneyRow key={index} labelSpan={2} marker="data-refund-part" label={`${tr('refund_paid_with', 'Paid back with')} ${part.method}`} amount={refundPartAmount(part, fmtUSD, fmtKHR)} />
                    ))}
                  </>
                )}
              </tfoot>
            </table>
          </div>
        </section>

        {/* The replacement sale is a second, separate document, so it keeps
            its own table rather than being folded into the return's rows --
            but it now uses the same columns and the same MoneyRow footer as
            everything else instead of its own flex list. The supplier /
            customer money summary that used to repeat down here is gone: it
            is the tfoot of the items table above, where it aligns with the
            line amounts it is the sum of. */}
        {replacementItems.length > 0 ? (
          <section className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 dark:border-emerald-800 dark:bg-emerald-900/20">
            <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-emerald-600 dark:text-emerald-400">
              <Repeat className="mr-1 inline h-3.5 w-3.5 align-[-2px]" aria-hidden="true" />{tr('replacement_sale_items_label', 'Replacement sale items')} ({replacementItems.length})
            </div>
            <div className="overflow-x-auto">
              <table className="list-table w-full text-sm">
                <thead>
                  <tr>
                    <th className="px-1.5 py-1.5 text-left sm:px-2">{tr('product', 'Product')}</th>
                    <th className="px-1.5 py-1.5 text-right sm:px-2">{tr('qty_short', 'Qty')}</th>
                    {!isSupplier || canViewCosts ? <th className="px-1.5 py-1.5 text-right sm:px-2">{tr('line_total', 'Line total')}</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {replacementItems.map((line, index) => (
                    <tr key={`${line.id || 'replacement'}-${index}`}>
                      <td className="break-words px-1.5 py-1.5 align-top sm:px-2 text-gray-700 dark:text-gray-300">
                        <CopyableId
                          value={line.product_name || '-'}
                          copyLabel={`${tr('copy', 'Copy')} ${tr('product', 'Product')}`}
                          copiedLabel={tr('copied', 'Copied')}
                          className="max-w-full"
                          valueClassName="break-words text-gray-700 dark:text-gray-300"
                        />
                      </td>
                      <td className="whitespace-nowrap px-1.5 py-1.5 text-right align-top sm:px-2 tabular-nums text-gray-700 dark:text-gray-300">{line.quantity || 0}</td>
                      <td className="whitespace-nowrap px-1.5 py-1.5 text-right align-top sm:px-2 font-medium tabular-nums text-gray-900 dark:text-white">
                        {fmtUSD(coerceMoney(line.total_usd))}
                        {isPositiveMoney(line.total_khr) ? <div className="text-[11px] font-normal text-gray-400">{fmtKHR(coerceMoney(line.total_khr))}</div> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
                {/* Two eras read side by side, on the shared row rhythm.
                    CURRENT: the replacement is its own sale, so the totals
                    row names that sale's receipt and its own total --
                    nothing is netted.
                    HISTORICAL: a return recorded under the old exchange
                    model carries settlement_mode/settlement_diff_usd
                    (migration 0074). Nothing writes those any more, but they
                    are the only record of what actually happened on that
                    day, so they are still read and shown -- labelled as the
                    settlement they were, never re-presented as today's
                    model. */}
                <tfoot className="border-t border-emerald-200 dark:border-emerald-800">
                  {ret.settlement_mode ? (
                    <MoneyRow
                      marker="data-historical-settlement"
                      labelSpan={2}
                      tone="credit"
                      label={`${tr('historical_settlement', 'Recorded as an exchange')} · ${ret.settlement_mode === 'price_difference'
                        ? tr('price_difference', 'Price difference')
                        : tr('even_exchange', 'Even exchange')}`}
                      amount={ret.settlement_mode === 'price_difference'
                        ? (Number(ret.settlement_diff_usd || 0) > 0 ? '+' : '−') + fmtUSD(Math.abs(Number(ret.settlement_diff_usd || 0)))
                        : '±0'}
                      sub={ret.settlement_mode === 'price_difference' && isPositiveMoney(Math.abs(Number(ret.settlement_diff_khr || 0)))
                        ? (Number(ret.settlement_diff_usd || 0) > 0 ? '+' : '−') + fmtKHR(Math.abs(Number(ret.settlement_diff_khr || 0)))
                        : null}
                    />
                  ) : (
                    <MoneyRow
                      marker="data-replacement-sale"
                      labelSpan={2}
                      tone="credit"
                      label={tr('replacement_sale_total', 'New sale total')}
                      note={ret.replacement_receipt_number ? <> · <ReturnReceiptLink saleId={ret.replacement_sale_id} receipt={ret.replacement_receipt_number} tr={tr} onLeave={onClose} /></> : null}
                      amount={fmtUSD(replacementItems.reduce((sum, line) => sum + Number(line.total_usd || 0), 0))}
                    />
                  )}
                </tfoot>
              </table>
            </div>
          </section>
        ) : null}
      </div>
    </Modal>
  )
}
