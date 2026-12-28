import type { InventoryCheckApproval, InventoryCheckLineChoice, InventoryCheckSessionItem } from '../../api/inventoryChecksTransport.ts'
import { LOSS_STOCK_KINDS, readStockKind, type StockKind } from '../../utils/stockKindNote.ts'
import { baselineOf, effectiveCounted, effectiveLotCounted } from './inventoryCheckApprovalLines.ts'
import { DEFAULT_COUNT_NOTE } from './inventoryCheckStatus.ts'

/** What the approver has set on one line; a field left out is the counter's. Pure: the panel draws it, the approve request carries it. */
export type ApprovalChoice = { kind?: StockKind | ''; note?: string; found?: number | '' }
const EPSILON = 1e-9
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/** What approving a line moves, in units: how many the branch loses (dates that only swapped units lose none) and whether one total is above what the counter saw. */
export function lineMoves(item: InventoryCheckSessionItem, approval: InventoryCheckApproval): { lowers: number; raisesTotal: boolean } {
  const dates = (item.lot_lines ?? []).filter(line => line.scope === 'lot')
  if (dates.length) {
    const net = dates.reduce((sum, line) => sum + (finite(line.seen) ? line.seen - effectiveLotCounted(item, approval, line) : 0), 0)
    return { lowers: net > EPSILON ? net : 0, raisesTotal: false }
  }
  const counted = effectiveCounted(item, approval), seen = baselineOf(item, approval)
  if (!finite(counted) || !finite(seen)) return { lowers: 0, raisesTotal: false }
  return { lowers: seen - counted > EPSILON ? seen - counted : 0, raisesTotal: counted - seen > EPSILON }
}

/** The Operation, Note and received date the line would be applied with. */
export function lineSays(item: InventoryCheckSessionItem, choice: ApprovalChoice | undefined): { kind: StockKind | ''; note: string; found: number | '' } {
  const counterNote = item.reason && item.reason !== DEFAULT_COUNT_NOTE ? item.reason : ''
  return { kind: readStockKind(choice?.kind || item.removal_kind), note: choice?.note ?? counterNote, found: choice?.found ?? item.found_batch_id ?? '' }
}

/** What still stops this line from being approved. A line the counter explained needs no note of the approver's. */
export function lineGaps(item: InventoryCheckSessionItem, approval: InventoryCheckApproval, choice: ApprovalChoice | undefined): { kind: boolean; note: boolean; date: boolean } {
  const moves = lineMoves(item, approval), says = lineSays(item, choice)
  return { kind: moves.lowers > 0 && !says.kind, note: moves.lowers > 0 && !says.note.trim() && !item.removal_kind, date: moves.raisesTotal && !says.found }
}

/** What the approve request sends for these lines: only what the server needs or the approver changed. */
export function lineChoices(items: readonly InventoryCheckSessionItem[], approval: InventoryCheckApproval, choices: Readonly<Record<string, ApprovalChoice | undefined>>): InventoryCheckLineChoice[] {
  return items.flatMap(item => {
    const choice = choices[String(item.product_id)]
    if (!choice) return []
    const moves = lineMoves(item, approval)
    const sent: InventoryCheckLineChoice = { productId: Number(item.product_id),
      ...(moves.lowers > 0 && choice.kind ? { removal_kind: choice.kind } : {}),
      ...(choice.note?.trim() ? { note: choice.note.trim() } : {}),
      ...(moves.raisesTotal && choice.found ? { found_batch_id: choice.found } : {}) }
    return Object.keys(sent).length > 1 ? [sent] : []
  })
}

/** The units these lines lose, by loss operation (Count is no loss). */
export function lossTotals(items: readonly InventoryCheckSessionItem[], approval: InventoryCheckApproval, choices: Readonly<Record<string, ApprovalChoice | undefined>>): Array<{ kind: StockKind; units: number }> {
  const totals = new Map<StockKind, number>()
  for (const item of items) {
    const { lowers } = lineMoves(item, approval), { kind } = lineSays(item, choices[String(item.product_id)])
    if (lowers > 0 && kind && LOSS_STOCK_KINDS.includes(kind)) totals.set(kind, (totals.get(kind) ?? 0) + lowers)
  }
  return LOSS_STOCK_KINDS.flatMap(kind => totals.has(kind) ? [{ kind, units: Math.round((totals.get(kind) as number) * 10000) / 10000 }] : [])
}
