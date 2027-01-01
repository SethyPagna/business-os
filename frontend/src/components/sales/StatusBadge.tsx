import { returnWaitsForConfirmation, saleStatusChipWords, saleStatusDisplay } from '../../utils/saleStatusDisplay.ts'
import { debtLoweredByReturnUsd, saleOwed, type SaleOwedRow } from '../../utils/saleOwed.ts'

type SaleStatus = 'completed' | 'awaiting_payment' | 'awaiting_delivery' | 'cancelled' | 'partial_return' | 'returned'
type TranslateFn = (key: string) => string

export const STATUS_COLORS: Record<SaleStatus, string> = {
  completed: 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400',
  awaiting_payment: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-200',
  awaiting_delivery: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-200',
  cancelled: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  partial_return: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-200',
  returned: 'bg-blue-200 text-blue-900 dark:bg-blue-900/60 dark:text-blue-100',
}

export const STATUS_LABELS: Record<SaleStatus, string> = {
  completed: 'Completed',
  awaiting_payment: 'Not Paid',
  awaiting_delivery: 'Awaiting Delivery',
  cancelled: 'Cancelled',
  partial_return: 'Partial Return',
  returned: 'Returned',
}

export const ALL_STATUSES = Object.keys(STATUS_LABELS) as SaleStatus[]

function isSaleStatus(value: unknown): value is SaleStatus {
  return typeof value === 'string' && value in STATUS_LABELS
}

export function getStatusLabel(status: unknown, t?: TranslateFn) {
  const keys: Record<SaleStatus, string> = {
    completed: 'status_completed',
    awaiting_payment: 'status_awaiting_payment',
    awaiting_delivery: 'status_awaiting_delivery',
    cancelled: 'status_cancelled',
    partial_return: 'status_partial_return',
    returned: 'status_returned',
  }
  if (isSaleStatus(status) && t) {
    const key = keys[status]
    const translated = t(key)
    if (translated && translated !== key) return translated
  }
  return isSaleStatus(status) ? STATUS_LABELS[status] : String(status || STATUS_LABELS.completed)
}

// Translation strings retain their existing symbols for non-badge contexts.
// The compact badge carries the status in text and color, so it omits those
// decorative prefixes without changing status values or translation keys.
const STATUS_DECORATION_PREFIX = /^[⏳🚚↩️\s]+/u

export function getStatusBadgeLabel(status: unknown, t?: TranslateFn) {
  return getStatusLabel(status, t).replace(STATUS_DECORATION_PREFIX, '').trim()
}

type SaleStatusRow = Parameters<typeof saleStatusChipWords>[0]

type StatusBadgeProps = {
  /** A sale row, shown in the two-status model: its status, then its tags (utils/saleStatusDisplay.ts). */
  sale?: SaleStatusRow
  /** A bare status word with no row behind it (a report bucket): one chip. */
  status?: unknown
  t?: TranslateFn
}

function saleStatusChips(sale: SaleStatusRow): SaleStatus[] {
  return saleStatusChipWords(sale).map((word) => isSaleStatus(word) ? word : 'completed')
}

function partPaidLabel(t?: TranslateFn) {
  const text = t?.('part_paid')
  return text && text !== 'part_paid' ? text : 'Part paid'
}

/** The badge as text, for a label or a detail row: "Completed · Returned". */
export function getSaleStatusText(sale: SaleStatusRow, t?: TranslateFn) {
  return [...saleStatusChips(sale).map((s) => getStatusBadgeLabel(s, t)), ...(saleOwed(sale as SaleOwedRow).partPaid ? [partPaidLabel(t)] : [])].join(' · ')
}

function Chip({ s, t }: { s: SaleStatus; t?: TranslateFn }) {
  return (
    <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${STATUS_COLORS[s]}`}>
      {getStatusBadgeLabel(s, t)}
    </span>
  )
}

/** Under a sale's total: what the customer still owes, and nothing when nothing is owed. One short word: on a phone a longer one pushes the tags away. */
export function StillOwed({ sale, t, fmtUSD }: { sale: SaleOwedRow; t: (key: string) => string | undefined; fmtUSD: (value: number) => string }) {
  const { owedUsd } = saleOwed(sale)
  return owedUsd > 0 ? <div className="whitespace-nowrap beside:whitespace-normal text-xs font-medium text-orange-700 dark:text-orange-300">{t('owes') || 'Owes'} {fmtUSD(owedUsd)}</div> : null
}

export type SaleMarksRow = SaleOwedRow & { return_review_state?: unknown; no_open_shift?: unknown }

/** Beside every StatusBadge of a sale: a return that lowered the debt and by how much, a full return still to be confirmed, a sale saved without an open shift (the sales list sends that one). */
export function SaleMarks({ sale, t, fmtUSD }: { sale: SaleMarksRow; t: (key: string) => string | undefined; fmtUSD: (value: number) => string }) {
  const lowered = debtLoweredByReturnUsd(sale)
  const marks = [
    ...(lowered > 0 ? [['debt', `min-w-[8.5rem] beside:min-w-0 ${STATUS_COLORS.returned}`, (t('return_debt_lowered') || '{status}, debt lowered by {amount}.')
      .replace('{status}', () => getStatusBadgeLabel(saleStatusDisplay(sale).returnTag, (key) => t(key) || key)).replace('{amount}', () => fmtUSD(lowered))]] : []),
    ...(returnWaitsForConfirmation(sale) ? [['confirm', 'bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200', t('return_to_confirm') || 'To confirm']] : []),
    ...(sale.no_open_shift === true ? [['shift', 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200', t('no_open_shift') || 'No shift']] : []),
  ]
  return marks.length ? <span className="mt-1 flex flex-wrap gap-1">{marks.map(([mark, tone, text]) => <span key={mark} data-sale-mark={mark} className={`rounded px-1.5 py-0.5 text-xs font-medium ${tone}`}>{text}</span>)}</span> : null
}

export default function StatusBadge({ sale, status, t }: StatusBadgeProps) {
  // SaleMarks names the return together with the debt it lowered.
  const chips = sale ? saleStatusChips(sale).filter((word) => !(debtLoweredByReturnUsd(sale as SaleOwedRow) > 0 && (word === 'returned' || word === 'partial_return'))) : [isSaleStatus(status) ? status : 'completed']
  // Money was taken and some is still owed: Not Paid, or an old Completed sale that is short.
  const partPaid = !!sale && saleOwed(sale as SaleOwedRow).partPaid
  if (chips.length === 1 && !partPaid) return <Chip s={chips[0]} t={t} />
  return (
    <span className="inline-flex flex-nowrap items-center gap-1">
      {chips.map((s) => <Chip key={s} s={s} t={t} />)}
      {partPaid ? <span className="rounded-full bg-orange-100 px-2 py-0.5 text-xs font-medium text-orange-800 dark:bg-orange-900/40 dark:text-orange-200">{partPaidLabel(t)}</span> : null}
    </span>
  )
}
