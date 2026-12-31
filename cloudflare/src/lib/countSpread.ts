// A count typed as one total, put on the received dates (owner A203). Fewer than the books: take from the oldest received date on, never below zero, as the till does when
// no date is picked. More: all of it on the oldest date that still has stock, so a unit lost in one count and found in the next leaves the books as they were.
import { allocateAcrossLots } from './productBatches'

export type SpreadLine = { batchId: number; from: number; to: number }

/** The units for a viewer: without the received-date field, no date by date figures. The total and the Set stay as they are. */
export const unitsForViewer = <T extends { spread?: unknown }>(units: T[], seesDates: boolean): T[] =>
  seesDates ? units : units.map(({ spread: _spread, ...unit }) => unit as T)
const EPSILON = 0.000000001
// Quantities with decimals: 0.3 - 0.1 must leave 0.1 on the next date, not 0.10000000000000002.
const exact = (value: number): number => Math.round(value * 1e9) / 1e9

/**
 * `dates` are the received dates of one product at one branch, in the till's order (TILL_LOT_ORDER_SQL). Answers only the dates whose figure changes, and `uncovered`, the part
 * of a shortage the dates cannot hold (the caller then writes nothing). A surplus with no stocked date answers no line: the caller keeps its own choice of date.
 * Where the dates hold more than the branch they are brought to the total, and the Set brings the branch with them (lib/stockLotAdjustment.ts). Dates that hold the total already: the first of
 * them is named with its own figure, for the Set to stand on.
 */
export function spreadTotal(dates: ReadonlyArray<{ batchId: number; quantity: number }>, branchNow: number, total: number): { lines: SpreadLine[]; uncovered: number } {
  const stocked = dates.filter(date => date.quantity > EPSILON)
  const inDates = exact(stocked.reduce((sum, date) => sum + date.quantity, 0)), over = inDates - branchNow > EPSILON
  const short = exact((over ? inDates : branchNow) - total)
  if (Math.abs(short) <= EPSILON) return { lines: over ? [{ batchId: stocked[0].batchId, from: stocked[0].quantity, to: stocked[0].quantity }] : [], uncovered: 0 }
  if (short < 0) {
    const first = stocked[0]
    return { lines: first ? [{ batchId: first.batchId, from: first.quantity, to: exact(first.quantity - short) }] : [], uncovered: 0 }
  }
  const { takes, uncovered } = allocateAcrossLots(stocked.map(date => ({ batchId: date.batchId, lotCode: null, expiryDate: null, available: date.quantity })), short)
  const held = new Map(stocked.map(date => [date.batchId, date.quantity]))
  const lines = takes.filter(take => take.quantity > EPSILON).map(take => ({ batchId: take.batchId, from: held.get(take.batchId)!, to: exact(held.get(take.batchId)! - take.quantity) }))
  return { lines, uncovered: exact(uncovered) > EPSILON ? exact(uncovered) : 0 }
}
