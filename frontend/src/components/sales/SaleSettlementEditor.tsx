import Sentences from '../shared/Sentences.tsx'
import { useEffect } from 'react'
import Plus from 'lucide-react/dist/esm/icons/plus.js'
import X from 'lucide-react/dist/esm/icons/x.js'
import type { SettlementRow } from './saleSettlement.ts'
import { paymentMethodIdentity, rowsWithMethod, settlementOutstandingUsd, settlementRowRielCashInvalid, settlementRowsIssue, settlementTotals } from './saleSettlement.ts'
import type { PaymentMethodKindMap } from '../../utils/paymentMethodKind.ts'
import { sumMoney4 } from '../../utils/moneyPrecision.ts'
import CashShiftNote, { useCashShiftGate } from '../shifts/CashShiftNote.tsx'
import { cashShiftBlocksSave, settlementCashRows, settlementTakesCash } from './settlementCashShift.ts'

type Props = {
  rows: SettlementRow[]
  configuredMethods: string[]
  exchangeRate: number
  totalUsd: number
  /** Change typed when the sale was made: it went back out of the recorded money, so the rest is that much larger. */
  changeGivenUsd?: number
  /** The sale's money basis, the one the Worker's settlement checks coverage on. */
  moneyPrecisionVersion: 0 | 1
  saving: boolean
  error: string
  recordedIssue: 'malformed' | 'mismatch' | 'allocation' | null
  allowRecordedEdits?: boolean
  /** The shop's pos_payment_method_kinds pins: which methods are drawer cash. */
  methodKinds?: PaymentMethodKindMap
  /** R40: the branch whose till takes this cash. When set, a new cash row with no open shift there shows the reason and the way through. */
  cashShift?: { branchId: number | null; branchName?: string | null; direction?: 'in' | 'out' } | null
  /** R40: true while the cash check blocks this save, so the form's Save waits with the note's reason showing. */
  onCashShiftBlockedChange?: (blocked: boolean) => void
  /** Money going back to the customer (returns/RefundParts.tsx): the words and the balance are those of a refund, and one tap turns what is left into riel. */
  refund?: { loweredUsd: number; maxRows: number; balance: { label: string; text: string; wrong: boolean }; inRiel: { text: string; onClick: () => void } | null } | null
  translate: (key: string, english: string, khmer?: string) => string
  fmtUSD: (value: number | string) => string
  fmtKHR: (value: number | string) => string
  onChange: (rows: SettlementRow[]) => void
}

export const MAX_SETTLEMENT_ROWS = 12
const noop = () => {}

export default function SaleSettlementEditor({ rows, configuredMethods, exchangeRate, totalUsd, changeGivenUsd = 0, moneyPrecisionVersion, saving, error, recordedIssue, allowRecordedEdits = false, methodKinds = {}, cashShift = null, onCashShiftBlockedChange, refund = null, translate, fmtUSD, fmtKHR, onChange }: Props) {
  const totals = settlementTotals(rows, exchangeRate)
  // Outstanding is the one definition of paid read as an amount: a tender
  // inside the half-cent band owes nothing (it completes the sale), so it is
  // never shown as a red fraction-of-a-cent balance.
  const due = { totalUsd: sumMoney4([totalUsd, changeGivenUsd]), exchangeRate, moneyPrecisionVersion }
  const remaining = settlementOutstandingUsd(rows, due)
  const change = Math.max(0, totals.paidEquivalentUsd - due.totalUsd)
  const balance = remaining > 0 ? remaining : change
  const balanceText = balance > 0 && balance < 0.01 ? `${balance.toFixed(4)} USD` : fmtUSD(balance)
  const rowIssue = settlementRowsIssue(rows, configuredMethods, allowRecordedEdits, methodKinds)
  const rateText = exchangeRate.toLocaleString(undefined, { maximumFractionDigits: 4 })
  const rowsLimitMessage = translate('sale_settlement_rows_limit', 'This sale has {count} recorded payment rows. Settlement supports at most {max}; no recorded rows were removed. Repair the record before completing it.', 'ការលក់នេះមានបន្ទាត់ការទូទាត់ដែលបានកត់ត្រា {count}។ ការបញ្ចប់ការទូទាត់គាំទ្រអតិបរមា {max} បន្ទាត់ ហើយមិនបានដកបន្ទាត់ដែលបានកត់ត្រាណាមួយទេ។ សូមកែទិន្នន័យ មុនបញ្ចប់។')
    .replace('{count}', String(rows.length))
    .replace('{max}', String(MAX_SETTLEMENT_ROWS))
  const reviewError = rows.length > MAX_SETTLEMENT_ROWS
    ? rowsLimitMessage
    : recordedIssue === 'malformed'
    ? translate('sale_settlement_record_malformed', 'The recorded payment details are malformed. Review and repair this sale before settling it.', 'ព័ត៌មានការទូទាត់ដែលបានកត់ត្រាមិនត្រឹមត្រូវ។ សូមពិនិត្យ និងកែការលក់នេះ មុនបញ្ចប់ការទូទាត់។')
    : recordedIssue === 'mismatch'
      ? translate('sale_settlement_record_mismatch', 'The recorded payment total does not match its payment lines. Review and repair this sale before settling it.', 'ចំនួនការទូទាត់ដែលបានកត់ត្រា មិនត្រូវនឹងបន្ទាត់ការទូទាត់ទេ។ សូមពិនិត្យ និងកែការលក់នេះ មុនបញ្ចប់ការទូទាត់។')
      : recordedIssue === 'allocation'
        ? translate('sale_settlement_allocation_missing', 'This sale has a combined payment summary without its original tender allocation. Repair the payment details before settling it.', 'ការលក់នេះមានសង្ខេបការទូទាត់រួម ប៉ុន្តែគ្មានការបែងចែកការទូទាត់ដើម។ សូមកែព័ត៌មានការទូទាត់ មុនបញ្ចប់។')
      : configuredMethods.length === 0
        ? translate('sale_settlement_methods_missing', 'No active payment methods are configured. Configure one before settling this sale.', 'មិនមានវិធីទូទាត់សកម្មដែលបានកំណត់ទេ។ សូមកំណត់វិធីមួយ មុនបញ្ចប់ការទូទាត់ការលក់នេះ។')
        : rowIssue === 'method'
          ? translate('sale_settlement_method_unavailable', 'Choose an active configured payment method for every row.', 'សូមជ្រើសវិធីទូទាត់សកម្មដែលបានកំណត់ សម្រាប់គ្រប់បន្ទាត់។')
          : ''
  const patchRow = (id: string, patch: Partial<SettlementRow>) => onChange(rows.map((row) => row.id === id ? { ...row, ...patch } : row))
  const addMethod = (method: string) => {
    onChange(rowsWithMethod(rows, method, due, `settlement-${Date.now()}-${rows.length}`))
  }

  return (
    <div className="mt-3 rounded-xl border border-emerald-200 bg-emerald-50/60 p-3 dark:border-emerald-800/70 dark:bg-emerald-950/20">
      <div className="text-xs font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-300">
        {refund ? translate('refund_paid_with', 'Paid back with', 'សងវិញតាម') : translate('record_payment', 'Record payment', 'កត់ត្រាការទូទាត់')}
      </div>
      <p className="mt-1 text-xs leading-relaxed text-gray-500 dark:text-gray-400">
        <Sentences text={(refund ? '1 USD = {rate} KHR' : allowRecordedEdits
          ? translate('sale_payment_correction_hint', 'Correct the recorded tender method or amount. This creates an audited correction receipt.', 'កែវិធី ឬចំនួនទឹកប្រាក់ដែលបានកត់ត្រា។ វានឹងបង្កើតបង្កាន់ដៃកែតម្រូវដែលមានកំណត់ត្រា។')
          : translate('sale_settlement_rate_hint', 'Current rate: 1 USD = {rate} KHR. Recorded USD and KHR amounts stay in their original currency.', 'អត្រាបច្ចុប្បន្ន៖ 1 USD = {rate} រៀល។ ចំនួន USD និង KHR ដែលបានកត់ត្រា នៅតែរក្សារូបិយប័ណ្ណដើម។')).replace('{rate}', rateText)} />
      </p>

      <div className="mt-3 flex max-w-full flex-wrap items-center gap-1.5" aria-label={translate('payment_methods', 'Payment methods', 'វិធីទូទាត់')}>
        {configuredMethods.map((method) => {
          const selected = rows.some((row) => paymentMethodIdentity(row.method) === paymentMethodIdentity(method))
          return (
            <button
              key={method}
              type="button"
              className={`min-h-8 max-w-full rounded-lg border px-2 py-1 text-xs font-medium leading-tight ${selected ? 'border-emerald-600 bg-emerald-600 text-white' : 'border-gray-300 bg-white text-gray-700 hover:border-emerald-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200'}`}
              aria-label={`${translate('add_payment_method', 'Add payment method', 'បន្ថែមវិធីទូទាត់')}: ${method}`}
              disabled={saving || rows.length >= (refund?.maxRows ?? MAX_SETTLEMENT_ROWS)}
              onClick={() => addMethod(method)}
            >
              <span className="inline-flex min-w-0 items-center gap-1"><Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /><span className="detail-scroll-text">{method}</span></span>
            </button>
          )
        })}
      </div>

      <div className="mt-3 space-y-2">
        {rows.map((row, index) => {
          // A refund credit row is locked in every mode, payment corrections included (allowRecordedEdits).
          const locked = row.refundCredit === true || (row.id.startsWith('recorded-') && !allowRecordedEdits)
          return (
          <div key={row.id} className="rounded-lg border border-gray-200 bg-white p-2 dark:border-gray-700 dark:bg-gray-800/80">
            <div className="mb-2 flex min-h-11 items-center justify-between gap-2">
              <span className="min-w-0 detail-scroll-text text-sm font-semibold text-gray-800 dark:text-gray-100">
                {row.method || translate('payment_method', 'Payment method', 'វិធីទូទាត់')}
                {row.refundCredit === true
                  ? <span className="ml-2 text-xs font-normal text-gray-400" data-refund-credit-label>{translate('refund_credit', 'Refund credit', 'ប្រាក់សងវិញ')}</span>
                  : row.id.startsWith('recorded-') ? <span className="ml-2 text-xs font-normal text-gray-400">{translate('recorded', 'Recorded', 'បានកត់ត្រា')}</span> : null}
              </span>
              <button
                type="button"
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-red-500 hover:bg-red-50 disabled:opacity-40 dark:hover:bg-red-900/20"
                aria-label={`${translate('remove', 'Remove', 'ដក')} ${row.method}`}
                disabled={saving || row.refundCredit === true || (!allowRecordedEdits && (rows.length === 1 || row.id.startsWith('recorded-')))}
                onClick={() => onChange(rows.filter((entry) => entry.id !== row.id))}
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="block text-xs text-gray-500 dark:text-gray-400">
                USD
                <input
                  className="input mt-1 h-11 w-full text-sm"
                  type="number"
                  min="0"
                  step={locked ? 'any' : '0.01'}
                  inputMode="decimal"
                  aria-label={`${row.method} USD ${index + 1}`}
                  disabled={saving || locked}
                  value={row.usd}
                  onChange={(event) => patchRow(row.id, { usd: event.target.value })}
                />
              </label>
              <label className="block text-xs text-gray-500 dark:text-gray-400">
                KHR
                <input
                  className="input mt-1 h-11 w-full text-sm"
                  type="number"
                  min="0"
                  step="1"
                  inputMode="numeric"
                  aria-label={`${row.method} KHR ${index + 1}`}
                  aria-invalid={settlementRowRielCashInvalid(row, allowRecordedEdits, methodKinds) || undefined}
                  disabled={saving || locked}
                  value={row.khr}
                  onChange={(event) => patchRow(row.id, { khr: event.target.value })}
                />
                {settlementRowRielCashInvalid(row, allowRecordedEdits, methodKinds) ? <span className="ui-error-field mt-1 block" role="alert" data-riel-cash-error>{translate('riel_cash_not_hundreds', 'Cash riel must be whole 100៛ notes.', 'រៀលសាច់ប្រាក់ ត្រូវគត់ ១០០៛។')}</span> : null}
              </label>
            </div>
          </div>
          )
        })}
      </div>

      {refund?.inRiel ? <button type="button" className="btn-secondary mt-2 min-h-9 px-3 py-1 text-xs" disabled={saving} onClick={refund.inRiel.onClick}>{refund.inRiel.text}</button> : null}
      {refund ? (
        <dl className="mt-3 grid gap-1 rounded-lg bg-white/80 p-3 text-xs dark:bg-gray-900/40">
          {refund.loweredUsd > 0 ? <div className="flex items-center justify-between gap-3"><dt>{translate('debt_lowered', 'Debt lowered', 'បានបន្ថយប្រាក់ជំពាក់')}</dt><dd className="text-right font-semibold">{fmtUSD(refund.loweredUsd)}</dd></div> : null}
          <div className="flex items-center justify-between gap-3"><dt>{translate('refund_to_pay_back', 'To pay back', 'ត្រូវសងវិញ')}</dt><dd className="text-right font-semibold">{fmtUSD(totalUsd)}</dd></div>
          <div data-refund-balance={refund.balance.wrong ? 'wrong' : 'ok'} role="status" className="flex items-center justify-between gap-3"><dt>{refund.balance.label}</dt><dd className={`text-right font-semibold ${refund.balance.wrong ? 'text-red-600' : 'text-emerald-700 dark:text-emerald-300'}`}>{refund.balance.text}</dd></div>
        </dl>
      ) : <dl className="mt-3 grid gap-1 rounded-lg bg-white/80 p-3 text-xs dark:bg-gray-900/40">
        <div className="flex items-center justify-between gap-3"><dt>{translate('amount_paid', 'Amount paid', 'ចំនួនទូទាត់')}</dt><dd className="text-right font-semibold">{fmtUSD(totals.amountPaidUsd)} · {fmtKHR(totals.amountPaidKhr)}</dd></div>
        {changeGivenUsd > 0 ? <div data-change-given="" className="flex items-center justify-between gap-3"><dt>{translate('change_given', 'Change given', 'ប្រាក់អាប់ដែលឲ្យ')}</dt><dd className="text-right font-semibold">−{fmtUSD(changeGivenUsd)}</dd></div> : null}
        <div className="flex items-center justify-between gap-3"><dt>{translate('total', 'Total', 'សរុប')}</dt><dd className="text-right font-semibold">{fmtUSD(totalUsd)}</dd></div>
        <div className="flex items-center justify-between gap-3"><dt>{remaining > 0 ? translate('outstanding_balance', 'Outstanding', 'នៅជំពាក់') : translate('change', 'Change', 'ប្រាក់អាប់')}</dt><dd className={`text-right font-semibold ${remaining > 0 ? 'text-red-600' : 'text-emerald-700 dark:text-emerald-300'}`}>{balanceText}</dd></div>
      </dl>}
      {cashShift && settlementTakesCash(rows, methodKinds, allowRecordedEdits) ? <SettlementCashShiftNote rows={rows} cashShift={cashShift} onBlockedChange={onCashShiftBlockedChange ?? noop} /> : null}
      {error || reviewError ? <p className="ui-error mt-2" role="alert"><Sentences text={error || reviewError} /></p> : null}
    </div>
  )
}

/** Mounted only while a new cash row has an amount, so the shift is read (once per branch, shared with the POS) only when it matters. */
function SettlementCashShiftNote({ rows, cashShift, onBlockedChange }: { rows: SettlementRow[]; cashShift: NonNullable<Props['cashShift']>; onBlockedChange: (blocked: boolean) => void }) {
  const direction = cashShift.direction ?? 'in'
  const { gate, state } = useCashShiftGate(cashShift.branchId, settlementCashRows(rows))
  const blocked = cashShiftBlocksSave(gate)
  useEffect(() => {
    onBlockedChange(cashShiftBlocksSave(gate))
    return () => onBlockedChange(false)
  }, [blocked, onBlockedChange])
  return <CashShiftNote gate={gate} state={state} branchId={cashShift.branchId} branchName={cashShift.branchName ?? null} direction={direction} className="mt-2" />
}
