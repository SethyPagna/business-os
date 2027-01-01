import { stockReasonWords } from '../../utils/stockKindNote.ts'
import { stockConditionLabel } from '../../utils/stockCondition.ts'
import type { StockLineReview } from '../../utils/stockSessionDraft.ts'

type Translate = (key: string, fallbackEn?: string, fallbackKm?: string) => string

function Change({ label, before, after }: { label: string; before: string; after: string }) {
  return (
    <span className="inline-flex min-w-0 max-w-full flex-wrap items-baseline">
      {label ? <span className="mr-1 text-gray-400">{label}</span> : null}
      <span className="tabular-nums">{before}</span>
      <span aria-hidden="true" className="px-0.5 text-gray-400">→</span>
      <span className="min-w-0 max-w-full break-words font-semibold tabular-nums text-gray-900 dark:text-gray-100">{after}</span>
    </span>
  )
}

/**
 * The last step (spec 4.3): the session's facts, then before -> after per line.
 * It is the review the confirm-dialog rule asks for, so no popup follows it.
 */
export default function StockSessionReviewStep({ tr, usdSymbol, canViewCosts, summary, reviews, changed = {}, onConfirm, onRemove, busy }: {
  tr: Translate
  usdSymbol: string
  canViewCosts: boolean
  /** One or two short lines: "Shop · Supplier X", "30/09/2026 · Paid $123.45". */
  summary: string[]
  reviews: StockLineReview[]
  /** Lines whose stock changed after they were entered, by key: what to say. Each waits to be confirmed or removed. */
  changed?: Record<string, string>
  onConfirm?: (key: string) => void
  onRemove?: (key: string) => void
  busy?: boolean
}) {
  const stockLabel = tr('stock', 'Stock')
  const why = (review: StockLineReview): string => stockReasonWords(review.savedReason, tr)
  const cost4 = (value: number | null): string => (value == null ? tr('cost_unknown', 'Unknown cost') : `${usdSymbol}${value.toFixed(4)}`)
  const money2 = (value: number | null): string => (value == null ? '—' : `${usdSymbol}${value.toFixed(2)}`)
  return (
    <div className="space-y-2" data-stock-session-review>
      <div className="rounded-xl bg-gray-50 px-3 py-2 text-sm text-gray-700 dark:bg-gray-900/40 dark:text-gray-200">
        {summary.map((line) => <div key={line} className="break-words">{line}</div>)}
      </div>
      {canViewCosts && reviews.some(review => review.mode === 'add' && !review.quantityOnly) ? <p className="break-words text-[11px] text-gray-500">{tr('stock_cost_estimate_advisory', 'Estimate from current received lots. The saved cost may change before completion.')}</p> : null}
      <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200 dark:divide-gray-700 dark:border-gray-700">
        {reviews.map((review) => {
          const lot = review.lotBefore != null && review.lotAfter != null
            ? <Change label={review.lotLabel} before={String(review.lotBefore)} after={String(review.lotAfter)} />
            : null
          const stock = <Change label={stockLabel} before={String(review.stockBefore)} after={String(review.stockAfter)} />
          return (
            <li key={review.key} className="px-3 py-1.5 text-sm">
              <div className="break-words font-medium text-gray-900 dark:text-gray-100">
                {review.name}
                {review.mode === 'add' && review.freeQuantity > 0 ? <span className="ml-1.5 text-xs font-normal text-emerald-700 dark:text-emerald-300">{tr('stock_free_suffix', '{n} free').replace('{n}', String(review.freeQuantity))}</span> : null}
              </div>
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-gray-600 dark:text-gray-300">
                {review.barcode ? <span className="break-all dense-id text-[10px] text-gray-400">{review.barcode}</span> : null}
                {review.mode === 'set' ? <>{(review.held || []).map((step) => <span key={step.tag} className="inline-flex flex-wrap items-baseline gap-x-1"><Change label={stockConditionLabel(step.tag)} before={String(step.before)} after={String(step.after)} />{step.action === 'hold' ? null : <span>({step.action === 'dispose' ? tr('stock_held_thrown', 'Thrown away') : tr('back_to_stock', 'Back to stock')})</span>}<span aria-hidden="true">·</span></span>)}{lot}{lot ? <span aria-hidden="true">·</span> : null}{stock}{review.otherDates != null ? <>{review.otherDates > 0 ? <><span aria-hidden="true">·</span><span>{tr('stock_other_dates_hold', 'Other dates hold {n}').replace('{n}', String(review.otherDates))}</span></> : null}<span className="basis-full">{tr('stock_dates_over_branch_note', 'The dates held more than the branch. The branch follows its dates.')}</span></> : null}{review.newUnitCost != null ? <><span aria-hidden="true">·</span><span>{tr('received_date_new', 'New · {date}').replace('{date}', review.lotLabel)}</span>{canViewCosts ? <><span aria-hidden="true">·</span><span>{tr('cost', 'Cost')} {cost4(review.newUnitCost)}</span></> : null}</> : null}{review.savedReason ? <><span aria-hidden="true">·</span><span>{why(review)}</span></> : null}</> : null}
                {review.mode === 'remove' ? <>{stock}{lot ? <><span aria-hidden="true">·</span>{lot}</> : null}<span aria-hidden="true">·</span><span>{review.tag || why(review) || tr('stock_remove_entirely', 'Remove entirely')}</span></> : null}
                {review.mode === 'add' ? (
                  <>
                    {review.lotLabel ? <><span>{review.lotLabel}</span><span aria-hidden="true">·</span></> : null}
                    {stock}
                    {canViewCosts && !review.quantityOnly ? <><span aria-hidden="true">·</span><span aria-live="polite"><Change label={tr('stock_cost_estimate', 'Cost estimate')} before={cost4(review.costBefore)} after={review.costPreview?.status === 'ready' ? cost4(review.costAfter) : review.costPreview?.status === 'calculating' ? tr('stock_cost_estimate_calculating', 'Calculating…') : tr('stock_cost_estimate_unavailable', 'Estimate unavailable')} /></span></> : null}
                    {review.priceAfter != null ? <><span aria-hidden="true">·</span><Change label={tr('price', 'Price')} before={money2(review.priceBefore)} after={money2(review.priceAfter)} /></> : null}
                    {review.wholesaleAfter != null ? <><span aria-hidden="true">·</span><Change label={tr('wholesale_short', 'Wholesale')} before={money2(review.wholesaleBefore)} after={money2(review.wholesaleAfter)} /></> : null}
                    {review.tag ? <><span aria-hidden="true">·</span><span>{review.tag} +{review.heldAdded} · {tr('stock_tagged_not_sellable', 'Not sellable')}</span></> : null}
                  </>
                ) : null}
                {review.reason ? <span className="min-w-0 break-words text-[11px] text-gray-400">{review.reason}</span> : null}
              </div>
              {changed[review.key] ? (
                <div className="flex flex-wrap items-center justify-end gap-2 pt-1" data-stock-changed>
                  <p role="alert" className="ui-error-field min-w-0 flex-1 basis-48 break-words">{changed[review.key]}</p>
                  <button type="button" disabled={busy} onClick={() => onConfirm?.(review.key)} className="btn-secondary min-h-10 px-3 py-1 text-sm">{tr('confirm', 'Confirm')}</button>
                  <button type="button" disabled={busy} onClick={() => onRemove?.(review.key)} className="btn-secondary min-h-10 px-3 py-1 text-sm">{tr('remove', 'Remove')}</button>
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
