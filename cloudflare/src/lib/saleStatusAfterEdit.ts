// A sale's payment state follows its total (owner, 24 Oct 2026: "a sale is either not paid or completed").
// Raised above the money taken, a paid sale is Not Paid for the rest; lowered until the money covers it, it is Completed again.
// The money taken stays as it is. The move is written into the two money snapshots an edit saves, so Undo and Redo put it back with the money.
import { deriveSalePaymentState } from './salePayments'
import { NOT_PAID_STATUS, saleStoredState } from './saleStatusResolution'

type SaleRow = Parameters<typeof deriveSalePaymentState>[0]['sale'] & { amount_paid_usd?: unknown; amount_paid_khr?: unknown }
export type SaleStatusSnapshot = { sale_status?: string; delivery_pending?: 0 | 1 }
type MoneySnapshot = SaleStatusSnapshot & { total_usd: number; exchange_rate?: number | null }

/** The status the sale takes with `total`, or null when it keeps its own. Money that cannot be read moves nothing. */
function statusForTotal(sale: SaleRow, after: MoneySnapshot): string | null {
  const { saleStatus, returnState } = saleStoredState(sale)
  if (saleStatus === 'cancelled' || returnState !== null) return null
  const change = after.total_usd - (Number(sale.total_usd) || 0)
  const covered = (row: SaleRow) => deriveSalePaymentState({
    sale: row, paidUsd: Number(sale.amount_paid_usd) || 0, paidKhr: Number(sale.amount_paid_khr) || 0, cause: 'amendment',
  }).covered
  try {
    const coveredAfter = covered({ ...sale, ...after })
    if (change > 0 && saleStatus !== NOT_PAID_STATUS && !coveredAfter) return NOT_PAID_STATUS
    // Covered before the edit as well: Not Paid on purpose, opened to correct its payment.
    if (change < 0 && saleStatus === NOT_PAID_STATUS && coveredAfter && !covered(sale)) return 'completed'
  } catch { /* unreadable */ }
  return null
}

/** Writes the status move into both snapshots. Returns the new status, or null when it stays. */
export function moveStatusWithTotal(sale: SaleRow, before: MoneySnapshot, after: MoneySnapshot): string | null {
  const status = statusForTotal(sale, after)
  if (!status) return null
  Object.assign(before, { sale_status: String(sale.sale_status || 'completed'), delivery_pending: Number(sale.delivery_pending) === 1 ? 1 : 0 })
  Object.assign(after, { sale_status: status, delivery_pending: saleStoredState(sale).deliveryPending ? 1 : 0 })
  return status
}

/** The status a replay must find: Undo what the edit left, Redo what Undo put back. A snapshot without one never moved the status. */
export function statusBeforeReplay(
  direction: 'undo' | 'redo',
  reversal: { saleStatus: string; moneyBefore: SaleStatusSnapshot; moneyAfter: SaleStatusSnapshot },
): string {
  return (direction === 'undo' ? reversal.moneyAfter : reversal.moneyBefore).sale_status ?? reversal.saleStatus
}
