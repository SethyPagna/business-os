// What a return pays back on a sale, to the cent as the Worker works it out (cloudflare/src/routes/returns.ts).
import { receiptTotalsFigures, returnOwedReductionUsd, type ReceiptTotalsSale } from '../../../utils/receiptTotals.ts'
import { refundCashShareUsd } from '../../sales/settlementCashShift.ts'
import type { RefundDue } from './refundParts.ts'

/** The value of the returned lines. The prices of an old sale can have four decimals. */
export const refundTotalUsd = (lines: readonly { unitUsd: number; quantity: number }[]): number =>
  Number(lines.reduce((sum, line) => sum + line.unitUsd * line.quantity, 0).toFixed(2))

/** What the sale still owes comes off the refund first, so a Not Paid sale hands back only what is above its debt. */
export function saleRefundDue(sale: ReceiptTotalsSale & { exchange_rate?: unknown }, totalRefundUsd: number): RefundDue {
  const carriesDebt = sale.sale_status === 'awaiting_payment' || returnOwedReductionUsd(sale) > 0
  return { dueUsd: refundCashShareUsd(totalRefundUsd, carriesDebt, receiptTotalsFigures(sale).outstandingUsd), rate: Number(sale.exchange_rate) || 4100 }
}
