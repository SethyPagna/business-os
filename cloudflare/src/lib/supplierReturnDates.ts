import type { D1Compat } from './db'
import { roundMoney4 } from './moneyPrecision'
import { allocateAcrossLots, readFifoLotAvailabilityForCart } from './productBatches'

export type SupplierReturnLinePlan = { takes: Array<{ batchId: number; quantity: number }>; unitCostUsd: number | null }

/**
 * The received dates a return to a supplier takes, line by line, and what those units cost: the dates that supplier delivered first (oldest first), then the
 * others in the till's order. A date without a recorded cost, and units under no date, cost what the request says. The supplier is matched as on the
 * supplier's own page (contacts.ts purchases): by id, or by name on a date that carries no id.
 */
export async function planSupplierReturnLines(db: D1Compat, supplier: { id: unknown; name: unknown }, lines: ReadonlyArray<{ productId: number; branchId: number; quantity: number; unitCostUsd: number | null }>): Promise<SupplierReturnLinePlan[]> {
  const dates = await readFifoLotAvailabilityForCart(db, lines)
  const ids = [...new Set([...dates.values()].flatMap((list) => list.map((lot) => lot.batchId)))]
  const received = new Map((ids.length ? await db.prepare('SELECT id,supplier_id,supplier_name,unit_cost_usd FROM product_batches WHERE id IN (SELECT value FROM json_each(?))')
    .all<{ id: number; supplier_id: number | null; supplier_name: string | null; unit_cost_usd: number | null }>([JSON.stringify(ids)]) : []).map((row) => [Number(row.id), row]))
  const supplierId = Number(supplier.id) || null
  const nameOf = (value: unknown) => String(value ?? '').trim().toLowerCase()
  const theirs = (batchId: number) => {
    const row = received.get(batchId)
    if (supplierId && row?.supplier_id != null) return Number(row.supplier_id) === supplierId
    return !!nameOf(supplier.name) && nameOf(row?.supplier_name) === nameOf(supplier.name)
  }
  for (const [key, list] of dates) dates.set(key, [...list.filter((lot) => theirs(lot.batchId)), ...list.filter((lot) => !theirs(lot.batchId))])
  return lines.map((line) => {
    const list = dates.get(`${line.productId}:${line.branchId}`) || []
    const { takes, uncovered } = allocateAcrossLots(list, line.quantity)
    for (const take of takes) list.find((lot) => lot.batchId === take.batchId)!.available -= take.quantity
    const parts = takes.map((take) => ({ quantity: take.quantity, cost: received.get(take.batchId)?.unit_cost_usd ?? line.unitCostUsd }))
    if (uncovered > 0) parts.push({ quantity: uncovered, cost: line.unitCostUsd })
    const cost = parts.some((part) => part.cost == null) ? null : parts.every((part) => part.cost === parts[0].cost) ? parts[0].cost
      : roundMoney4(parts.reduce((sum, part) => sum + part.quantity * Number(part.cost), 0) / line.quantity)
    return { takes: takes.map(({ batchId, quantity }) => ({ batchId, quantity })), unitCostUsd: cost ?? null }
  })
}
