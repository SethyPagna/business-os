import type { InventoryCheckApproval, InventoryCheckLineChoice, InventoryCheckSessionItem } from '../../api/inventoryChecksTransport.ts'
import { stockKindNoteGaps, stockKindNoteWire, type StockKindNoteAsks } from '../../utils/stockKindNote.ts'
import { baselineOf, effectiveCounted, effectiveLotCounted } from './inventoryCheckApprovalLines.ts'

/** What the approver has set on one line; a field left out is the counter's. Pure: the panel draws it, the approve request carries it. */
export type ApprovalChoice = { reason?: string; note?: string; found?: number | '' }
export type ApprovalChoices = Readonly<Record<string, ApprovalChoice | undefined>>
const EPSILON = 1e-9
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/**
 * What approving a line moves, in units: how many the branch loses (dates that only swapped units lose none), whether one total is above what the counter saw, and whether
 * any figure differs at all.
 */
export function lineMoves(item: InventoryCheckSessionItem, approval: InventoryCheckApproval): { lowers: number; raisesTotal: boolean; differs: boolean } {
  const dates = (item.lot_lines ?? []).filter(line => line.scope === 'lot')
  if (dates.length) {
    const falls = dates.map(line => finite(line.seen) ? line.seen - effectiveLotCounted(item, approval, line) : 0), net = falls.reduce((sum, fall) => sum + fall, 0)
    return { lowers: net > EPSILON ? net : 0, raisesTotal: false, differs: falls.some(fall => Math.abs(fall) > EPSILON) }
  }
  const counted = effectiveCounted(item, approval), seen = baselineOf(item, approval)
  if (!finite(counted) || !finite(seen)) return { lowers: 0, raisesTotal: false, differs: false }
  return { lowers: seen - counted > EPSILON ? seen - counted : 0, raisesTotal: counted - seen > EPSILON, differs: Math.abs(seen - counted) > EPSILON }
}
/** The words the line asks: below stock a Reason and a Note; every other difference a Note, unless the counter chose a reason. */
export function lineAsks(item: InventoryCheckSessionItem, approval: InventoryCheckApproval): StockKindNoteAsks | null {
  const moves = lineMoves(item, approval)
  return moves.lowers > 0 ? 'reason-note' : moves.differs && !item.stock_reason ? 'note' : null
}

/** The Reason, Note and received date the line would be applied with. */
export function lineSays(item: InventoryCheckSessionItem, choice: ApprovalChoice | undefined): { reason: string; note: string; found: number | '' } {
  return { reason: choice?.reason ?? item.stock_reason ?? '', note: choice?.note ?? item.note ?? '', found: choice?.found ?? item.found_batch_id ?? '' }
}

/** What still stops this line from being approved: its words (lineAsks), the counter's or the approver's; above stock also the received date. */
export function lineGaps(item: InventoryCheckSessionItem, approval: InventoryCheckApproval, choice: ApprovalChoice | undefined): { reason: boolean; note: boolean; date: boolean } {
  const says = lineSays(item, choice)
  return { ...stockKindNoteGaps(says, lineAsks(item, approval)), date: lineMoves(item, approval).raisesTotal && !says.found }
}
export const lineHasGap = (item: InventoryCheckSessionItem, approval: InventoryCheckApproval, choice: ApprovalChoice | undefined): boolean => Object.values(lineGaps(item, approval, choice)).some(Boolean)

/** What the approve request sends for these lines: only what the server needs or the approver changed. */
export function lineChoices(items: readonly InventoryCheckSessionItem[], approval: InventoryCheckApproval, choices: ApprovalChoices): InventoryCheckLineChoice[] {
  return items.flatMap(item => {
    const choice = choices[String(item.product_id)]
    if (!choice) return []
    const moves = lineMoves(item, approval)
    const { reason: note, stock_reason } = stockKindNoteWire({ reason: choice.reason ?? '', note: choice.note ?? '' }, lineAsks(item, approval))
    const sent: InventoryCheckLineChoice = { productId: Number(item.product_id), ...(stock_reason ? { stock_reason } : {}), ...(note ? { note } : {}), ...(moves.raisesTotal && choice.found ? { found_batch_id: choice.found } : {}) }
    return Object.keys(sent).length > 1 ? [sent] : []
  })
}

/**
 * The words the approver gave the first line, laid on every line that has none yet: a lowered line takes the reason too (a note it has stays its own), so only a lowered line can
 * give to one. Null when there is nothing to give or no line to take it.
 */
export function wordsForTheOthers(items: readonly InventoryCheckSessionItem[], approval: InventoryCheckApproval, choices: ApprovalChoices): { from: string; choices: Record<string, ApprovalChoice> } | null {
  const choiceOf = (item: InventoryCheckSessionItem) => choices[String(item.product_id)]
  const lowers = (item: InventoryCheckSessionItem) => lineAsks(item, approval) === 'reason-note'
  const explained = (item: InventoryCheckSessionItem) => { const gaps = lineGaps(item, approval, choiceOf(item)); return !gaps.reason && !gaps.note }
  const first = items.find(item => lowers(item) && choiceOf(item)?.reason && explained(item)) ?? items.find(item => lineAsks(item, approval) === 'note' && choiceOf(item)?.note && explained(item))
  if (!first) return null
  const { reason, note } = lineSays(first, choiceOf(first))
  const others = items.filter(item => lowers(item) ? lowers(first) && !lineSays(item, choiceOf(item)).reason : !explained(item))
  if (!others.length) return null
  return { from: String(first.product_id), choices: Object.fromEntries(others.map(item => [String(item.product_id), { ...choiceOf(item), ...(lowers(item) ? { reason } : {}), note: lineSays(item, choiceOf(item)).note || note }])) }
}
