import SaleSettlementEditor from '../sales/SaleSettlementEditor.tsx'
import type { SettlementRow } from '../sales/saleSettlement.ts'
import { rielCashFloor } from '../../utils/saleStatusResolution.ts'
import { MAX_REFUND_ROWS, refundBalance, refundInRiel, type RefundDue, type RefundMethods } from './helpers/refundParts.ts'

type Props = {
  due: RefundDue
  /** The part of the refund that lowers the debt of the sale instead. */
  loweredUsd?: number
  rows: SettlementRow[]
  methods: RefundMethods
  branchId: number | null
  saving: boolean
  t?: (key: string) => string | undefined
  fmtUSD: (value: number | string) => string
  fmtKHR: (value: number | string) => string
  onChange: (rows: SettlementRow[]) => void
}

/** "Paid back with": the methods of a refund, entered with the payment editor of the sales page. Nothing to pay back: one line, no fields. */
export default function RefundParts({ due, loweredUsd = 0, rows, methods, branchId, saving, t, fmtUSD, fmtKHR, onChange }: Props) {
  const khmer = /[\u1780-\u17FF]/.test(String(t?.('cancel') || ''))
  const tr = (key: string, english: string, km?: string): string => {
    const value = t?.(key)
    return value && value !== key ? value : khmer ? km || english : english
  }
  if (!(due.dueUsd > 0)) return (
    <p data-refund-none="" className="text-sm text-gray-600 dark:text-gray-300">
      {loweredUsd > 0 ? tr('refund_debt_only', 'This lowers the debt by {amount}. No money is paid back.').replace('{amount}', () => fmtUSD(loweredUsd)) : tr('refund_none', 'No money is paid back.')}
    </p>
  )
  const { leftUsd, matches } = refundBalance(rows, due)
  const leftKhr = Math.round(leftUsd * due.rate)
  const inRiel = refundInRiel(rows, due, methods.kinds)
  const balance = matches
    ? leftKhr > 0 && rows.some((row) => Number(row.khr) > 0)
      ? { label: tr('rpt_rounding', 'Rounding'), text: fmtKHR(leftKhr), wrong: false }
      : { label: tr('refund_left', 'Left to pay back'), text: fmtUSD(0), wrong: false }
    : leftUsd > 0
      ? { label: tr('refund_left', 'Left to pay back'), text: `${fmtUSD(leftUsd)}${rielCashFloor(leftUsd * due.rate) ? ` · ${fmtKHR(rielCashFloor(leftUsd * due.rate))}` : ''}`, wrong: true }
      : { label: tr('refund_too_much', 'Too much'), text: leftUsd > -0.005 ? fmtKHR(-leftKhr) : fmtUSD(-leftUsd), wrong: true }
  return (
    <div data-refund-parts="">
      <SaleSettlementEditor
        rows={rows}
        configuredMethods={[...methods.configured]}
        exchangeRate={due.rate}
        totalUsd={due.dueUsd}
        moneyPrecisionVersion={1}
        saving={saving}
        error=""
        recordedIssue={null}
        methodKinds={methods.kinds}
        cashShift={{ branchId, direction: 'out' }}
        refund={{
          loweredUsd, balance, maxRows: MAX_REFUND_ROWS,
          inRiel: inRiel ? { text: `${tr('refund_in_riel', 'In riel')}: ${fmtKHR(inRiel.khr)}`, onClick: () => onChange(inRiel.rows) } : null,
        }}
        translate={tr}
        fmtUSD={fmtUSD}
        fmtKHR={fmtKHR}
        onChange={onChange}
      />
    </div>
  )
}
