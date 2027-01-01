// What a sale row still owes, for the tag "Part paid" and the amount beside it: the receipt's own figure (receiptTotals.ts), read from the row alone.
import { returnOwedReductionUsd, type ReceiptTotalsSale } from './receiptTotals.ts'
import { isImportedSale, typedChangeUsd } from './salePayments.ts'
import { NOT_PAID_STATUS, recordedSaleOutstandingUsd, saleStoredState } from './saleStatusResolution.ts'

export type SaleOwedRow = ReceiptTotalsSale & {
  status_before_return?: unknown; return_state?: unknown; delivery_pending?: unknown
  legacy_receipt_number?: unknown; client_request_id?: unknown
}
export type SaleOwed = { owedUsd: number; partPaid: boolean }

/** What the returns of a Not Paid sale took off its debt: the server's own amount, never worked out here. 0 on any other sale. */
export function debtLoweredByReturnUsd(sale: SaleOwedRow): number {
  const { saleStatus, returnState } = saleStoredState(sale)
  const lowered = Number(sale.return_owed_reduction_usd)
  return saleStatus === NOT_PAID_STATUS && returnState && lowered > 0 ? lowered : 0
}

const NOTHING: SaleOwed = { owedUsd: 0, partPaid: false }

/**
 * A raise that change hides: "paid" counts the money handed over, also when part of it went back as change. For the sentence in the review only, no figure
 * is stored from it. `hiddenUsd` is what the raise to `newTotalUsd` still asks for beside `owedUsd` if the change was handed over; null when there is none.
 */
export function raiseHiddenByChange(sale: SaleOwedRow & { change_is_actual?: unknown; change_exchange_rate?: unknown }, newTotalUsd: number, owedUsd: number): { changeUsd: number; hiddenUsd: number } | null {
  const n = (value: unknown) => Number(value) || 0
  const rate = n(sale.exchange_rate)
  if (!(rate > 0) || !(newTotalUsd > n(sale.total_usd))) return null
  // Change the cashier typed has a dollar and a riel part; change the app worked out is one amount written in both.
  const change = Number(sale.change_is_actual) === 1 ? typedChangeUsd(sale) : n(sale.change_usd)
  const kept = n(sale.amount_paid_usd) + n(sale.amount_paid_khr) / rate - change
  const cents = (value: number) => Math.round(value * 100 + 1e-6) / 100
  const hiddenUsd = cents(Math.min(change, newTotalUsd - kept - owedUsd))
  return change > 0 && hiddenUsd > 0 ? { changeUsd: cents(change), hiddenUsd } : null
}

export function saleOwed(sale: SaleOwedRow): SaleOwed {
  const { saleStatus } = saleStoredState(sale)
  if (saleStatus === 'cancelled' || (saleStatus !== NOT_PAID_STATUS && isImportedSale(sale))) return NOTHING
  const paid = Number(sale.amount_paid_usd ?? sale.amount_paid) > 0 || Number(sale.amount_paid_khr) > 0
  try {
    const owed = recordedSaleOutstandingUsd({ ...sale, amount_paid_usd: sale.amount_paid_usd ?? sale.amount_paid, refund_usd: returnOwedReductionUsd(sale) })
    const owedUsd = Math.round(owed * 100 + Number.EPSILON) / 100
    return { owedUsd, partPaid: owedUsd > 0 && paid }
  } catch {
    return NOTHING
  }
}
