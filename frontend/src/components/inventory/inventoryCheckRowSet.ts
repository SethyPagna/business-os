import type { InventoryCheckSetLine, InventoryCheckStockDifference } from '../../api/inventoryChecksTransport.ts'
import type { InventoryCheckLotRow } from '../../types/inventoryChecks.ts'
import{ countCheck, lotCountOf, lotLines, type LotDraft } from './inventoryCheckLots.ts'
import { stockSetBody, stockSetDatesBody, type StockSetRequestBody } from './inventoryCheckTaskApproval.ts'

// The one Set of a count window: the whole product, to its typed total.
type SetProduct = Parameters<typeof countCheck>[0] & { id: number | string; name: string }
type SetDraft = { count: string; seen: number | null; lots?: LotDraft; stockMoved?: unknown }

/** The figure the person saw is not the stock of now: their count is not one to act on until they say so. */
export const seenIsNotNow = (product: { quantity?: number | null }, draft: { seen?: number | null }): boolean =>
  typeof draft.seen === 'number' && typeof product.quantity === 'number' && Math.abs(draft.seen - product.quantity) > 0.000000001

/** A complete count that would change stock, typed against the stock of now. */
export function rowSetReady(product: SetProduct, draft: (Omit<SetDraft, 'seen'> & { seen?: number | null }) | undefined): boolean {
  if (!draft || draft.stockMoved || seenIsNotNow(product, draft)) return false
  const check = countCheck(product, draft)
  return check.kind === 'done' && (check.difference !== 0 || check.datesDiffer)
}

const unit = (product: SetProduct, counted: number, stockNow: number) => ({ product_id: Number(product.id), name: product.name, counted, stock_now: stockNow, seen: stockNow, counted_at: null, moved_since_count: false })

/** Typed dates are written as typed. Empty when no total was checked by dates: the server then says which dates the total goes on. */
export function rowSetDatedUnits(product: SetProduct, draft: SetDraft): InventoryCheckStockDifference[] {
  const held = new Map<number, InventoryCheckLotRow>([...product.empty_lot_rows ?? [], ...product.lot_rows ?? []].map(row => [row.batchId, row]))
  return lotLines(draft.lots).flatMap(line => {
    const row = held.get(line.batchId), now = row?.quantity ?? 0
    // A date that holds nothing and was counted as nothing has no line to write.
    if (!now && !line.counted) return []
    return [{ ...unit(product, line.counted, now), scope: 'lot' as const, batch_id: line.batchId, received_at: row?.receivedAt ?? null, branch_now: Number(product.quantity) }]
  })
}

/** A total without typed dates, on the dates the server answered. */
export function rowSetTotalUnit(product: SetProduct, draft: SetDraft, line: InventoryCheckSetLine): InventoryCheckStockDifference {
  const total = lotCountOf(draft.count)
  return { ...unit(product, total.kind === 'valid' ? total.value : NaN, line.stock_now), scope: 'branch', batch_id: line.batch_id, received_at: line.received_at, ...(line.spread ? { spread: line.spread } : {}) }
}

export function rowSetBody(units: readonly InventoryCheckStockDifference[], branchId: number, reason: string, clientRequestId: string, stockReason?: string): StockSetRequestBody {
  return units[0].scope === 'lot' ? stockSetDatesBody(units, branchId, reason, clientRequestId, stockReason) : stockSetBody(units[0], branchId, reason, clientRequestId, stockReason)
}

/** The draft after its Set: the same count, measured against the stock the Set left, so the next Submit is a match. */
export function draftAfterSet<T extends SetDraft>(draft: T, branchQuantity: number, dates: ReadonlyMap<number, number>): T {
  const lots = draft.lots && Object.fromEntries(Object.entries(draft.lots).flatMap(([batch, entry]) => {
    const now = dates.get(Number(batch))
    if (now === undefined) return [[batch, entry]]
    return now > 0 ? [[batch, { ...entry, seen: now }]] : []
  }))
  return { ...draft, seen: branchQuantity, lots, stockMoved: undefined }
}
