import Sentences from '../shared/Sentences.tsx'
import { useCallback, useEffect, useRef, useState } from 'react'
import Modal from '../shared/Modal'
import StatsRangeRow from '../shared/StatsRangeRow.tsx'
import { todayDateTimeRange, type DateTimeRange } from '../shared/DateTimeRangePicker.tsx'
import { getDeliveryContactReport } from '../../api/salesTransport.ts'
import { useApp, useSync } from '../../AppContext.tsx'
import { fmtDate } from '../../utils/formatters'
import { deliveryProfitIsLoss, showsCourierCost, showsDeliveryProfit, showsLinkedExpenses } from './deliveryReportCourierMoney.ts'

// X3 (Part 395): "delivery can also check expenses of delivery by contact" --
// the per-courier drill on a delivery contact, mirroring the supplier
// Purchases modal. Figures come from /api/sales/delivery-contact-report
// (the shared salesAnalytics kernel), scoped by the X1 range picker.
// Old-system courier payments live in Fees as fee_type='delivery' rows
// (migration 0072); THIS view is the new system's structural truth --
// sales linked by delivery_contact_id.

type TranslateFn = (key: string) => string | undefined

interface DeliveryContactReportRow {
  delivery_contact_id: number | null
  delivery_contact_name: string
  deliveries: number
  charged_fee_usd: number
  absorbed_fee_usd: number
  // Absent when the account lacks sales:view_courier_cost.
  actual_cost_usd?: number
  actual_cost_count?: number
  linked_expense_count?: number
  linked_expense_usd?: number
  linked_expense_khr?: number
  delivery_margin_usd?: number
  last_delivery_at: string | null
  last_expense_at?: string | null
}

interface DeliveryContactReportModalProps {
  contactId: number | string
  contactName: string
  t: TranslateFn
  onClose: () => void
}

function tr(t: TranslateFn, key: string, fallback: string): string {
  return t(key) || fallback
}

export default function DeliveryContactReportModal({ contactId, contactName, t, onClose }: DeliveryContactReportModalProps) {
  const { fmtUSD } = useApp() as { fmtUSD: (value: unknown) => string }
  const money = (value: unknown): string => fmtUSD(Number(value) || 0)
  const expenseMoney = (usd: unknown, khr: unknown): string => `${money(usd)} · ${(Number(khr) || 0).toLocaleString()}៛`
  // Keep the loader's complete-range invariant while opening on Cambodia's
  // current business day. The picker continues to own later custom ranges.
  const [range, setRange] = useState<DateTimeRange>(() => todayDateTimeRange())
  const [row, setRow] = useState<DeliveryContactReportRow | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const requestRef = useRef(0)

  const load = useCallback(async () => {
    if (!range.startDate || !range.endDate) return
    const requestId = requestRef.current + 1
    requestRef.current = requestId
    setLoading(true)
    setError('')
    try {
      const params: Record<string, string | number> = {
        startDate: range.startDate,
        endDate: range.endDate,
        contactId: String(contactId),
      }
      if (range.startTime && range.endTime) {
        params.startTime = range.startTime
        params.endTime = range.endTime
      }
      const result = await getDeliveryContactReport(params) as { contacts?: DeliveryContactReportRow[] } | null
      if (requestRef.current !== requestId) return
      setRow(Array.isArray(result?.contacts) && result.contacts.length ? result.contacts[0] : null)
    } catch (err) {
      if (requestRef.current !== requestId) return
      setRow(null)
      setError(err instanceof Error && err.message ? err.message : tr(t, 'daily_report_failed', 'Could not load this report.'))
    } finally {
      if (requestRef.current === requestId) setLoading(false)
    }
  }, [contactId, range, t])

  useEffect(() => { load() }, [load])

  // A sale's driver edited while this report is open moves a delivery (and its expenses) between drivers.
  const { syncChannel } = useSync() as { syncChannel?: { channel?: string; ts?: number } | null }
  useEffect(() => {
    if (syncChannel?.channel === 'sales' || syncChannel?.channel === 'deliveryContacts') void load()
  }, [load, syncChannel?.channel, syncChannel?.ts])

  const stat = (label: string, value: string, hint?: string, tone = '') => (
    <div className="rounded-xl border border-slate-200 bg-white px-3 py-2 dark:border-slate-700 dark:bg-slate-900">
      <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">{label}</div>
      <div className={`text-sm font-semibold ${tone || 'text-slate-900 dark:text-white'}`}>{value}</div>
      {hint ? <div className="mt-0.5 text-[10px] text-slate-400">{hint}</div> : null}
    </div>
  )

  return (
    <Modal title={`${tr(t, 'delivery_report', 'Deliveries')} -- ${contactName}`} onClose={onClose} unsavedChanges="read-only">
      <div className="space-y-3">
        <StatsRangeRow
          range={range}
          onRangeChange={setRange}
          t={t}
          showTime
          showPresets
          className="w-full min-w-0"
        />

        {error ? (
          <div className="ui-error">
            <Sentences text={error} />
            <button type="button" className="ml-2 font-medium underline underline-offset-2" onClick={() => load()}>{tr(t, 'try_again', 'Try again')}</button>
          </div>
        ) : loading ? (
          <div className="grid grid-cols-2 gap-2">
            {[0, 1, 2, 3].map((cell) => <div key={cell} className="h-16 animate-pulse rounded-xl bg-slate-100 dark:bg-slate-800" />)}
          </div>
        ) : !row ? (
          <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-6 text-center text-sm text-slate-500 dark:border-slate-700 dark:bg-slate-800/40 dark:text-slate-400">
            {tr(t, 'no_deliveries_in_range', 'No deliveries for this contact in the selected range.')}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2">
              {stat(tr(t, 'deliveries', 'Deliveries'), String(row.deliveries),
                row.last_delivery_at ? `${tr(t, 'last_delivery', 'Last')}: ${fmtDate(row.last_delivery_at)}` : undefined)}
              {stat(tr(t, 'delivery_charged', 'Delivery fee charged'), money(row.charged_fee_usd))}
              {stat(tr(t, 'delivery_absorbed', 'Absorbed by store'), money(row.absorbed_fee_usd))}
              {showsCourierCost(row) ? stat(
                tr(t, 'delivery_actual_cost', 'Actual delivery cost'),
                money(row.actual_cost_usd),
                `${row.actual_cost_count ?? 0}/${row.deliveries} ${tr(t, 'recorded', 'recorded')}`,
              ) : null}
              {showsLinkedExpenses(row) ? stat(
                tr(t, 'linked_delivery_expenses', 'Linked expenses'),
                expenseMoney(row.linked_expense_usd, row.linked_expense_khr),
                `${row.linked_expense_count ?? 0} ${tr(t, 'expense_rows', 'expense rows')}${row.last_expense_at ? ` · ${tr(t, 'last_delivery', 'Last')}: ${fmtDate(row.last_expense_at)}` : ''}`,
              ) : null}
            </div>
            {showsDeliveryProfit(row) ? (
              <div className={`rounded-xl border px-3 py-2 text-sm font-semibold ${deliveryProfitIsLoss(row)
                ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-900/50 dark:bg-red-950/20 dark:text-red-300'
                : 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/20 dark:text-emerald-300'}`}>
                  {tr(t, 'delivery_margin', 'Delivery profit')}: {money(row.delivery_margin_usd)}
                <span className="ml-1.5 text-xs font-normal opacity-75">({tr(t, 'delivery_margin_hint', 'charged minus actual cost paid')})</span>
              </div>
            ) : null}
            {showsCourierCost(row) && (row.actual_cost_count ?? 0) < row.deliveries ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                <Sentences text={tr(t, 'delivery_cost_partial_hint', 'Some deliveries have no actual delivery cost. Totals include recorded costs only; missing costs are not zero.')} />
              </p>
            ) : null}
          </>
        )}
      </div>
    </Modal>
  )
}
