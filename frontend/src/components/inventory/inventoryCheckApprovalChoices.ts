import type { InventoryCheckApproval, InventoryCheckLineChoice, InventoryCheckSessionItem } from '../../api/inventoryChecksTransport.ts'
import { stockKindNoteGaps, stockKindNoteWire } from '../../utils/stockKindNote.ts'
import { baselineOf, effectiveCounted, effectiveLotCounted } from './inventoryCheckApprovalLines.ts'

/** What the approver has set on one line; a field left out is the counter's. Pure: the panel draws it, the approve request carries it. */
export type ApprovalChoice = { reason?: string; note?: string; found?: number | '' }
export type ApprovalChoices = Readonly<Record<string, ApprovalChoice | undefined>>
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

/** The Reason, Note and received date the line would be applied with. */
export function lineSays(item: InventoryCheckSessionItem, choice: ApprovalChoice | undefined): { reason: string; note: string; found: number | '' } {
  return { reason: choice?.reason ?? item.stock_reason ?? '', note: choice?.note ?? item.note ?? '', found: choice?.found ?? item.found_batch_id ?? '' }
}

/** What still stops this line from being approved: below stock a Reason and a Note, the counter's or the approver's; above it the received date. */
export function lineGaps(item: InventoryCheckSessionItem, approval: InventoryCheckApproval, choice: ApprovalChoice | undefined): { reason: boolean; note: boolean; date: boolean } {
  const moves = lineMoves(item, approval), says = lineSays(item, choice)
  return { ...stockKindNoteGaps(says, moves.lowers > 0 ? 'reason-note' : null), date: moves.raisesTotal && !says.found }
}
export const lineHasGap = (item: InventoryCheckSessionItem, approval: InventoryCheckApproval, choice: ApprovalChoice | undefined): boolean => Object.values(lineGaps(item, approval, choice)).some(Boolean)

/** What the approve request sends for these lines: only what the server needs or the approver changed. */
export function lineChoices(items: readonly InventoryCheckSessionItem[], approval: InventoryCheckApproval, choices: ApprovalChoices): InventoryCheckLineChoice[] {
  return items.flatMap(item => {
    const choice = choices[String(item.product_id)]
    if (!choice) return []
    const moves = lineMoves(item, approval)
    const { reason: note, stock_reason } = moves.lowers > 0 ? stockKindNoteWire({ reason: choice.reason ?? '', note: choice.note ?? '' }, 'reason-note') : {}
    const sent: InventoryCheckLineChoice = { productId: Number(item.product_id), ...(stock_reason ? { stock_reason } : {}), ...(note ? { note } : {}), ...(moves.raisesTotal && choice.found ? { found_batch_id: choice.found } : {}) }
    return Object.keys(sent).length > 1 ? [sent] : []
  })
}

/** The words the approver gave the first line, laid on every lowered line that has no reason yet (a note it has stays its own); null when there is nothing to give or no line to take it. */
export function wordsForTheOthers(items: readonly InventoryCheckSessionItem[], approval: InventoryCheckApproval, choices: ApprovalChoices): { from: string; choices: Record<string, ApprovalChoice> } | null {
  const choiceOf = (item: InventoryCheckSessionItem) => choices[String(item.product_id)]
  const lowered = items.filter(item => lineMoves(item, approval).lowers > 0)
  const first = lowered.find(item => choiceOf(item)?.reason && !lineHasGap(item, approval, choiceOf(item)))
  const others = lowered.filter(item => !lineSays(item, choiceOf(item)).reason)
  if (!first || !others.length) return null
  const { reason, note } = lineSays(first, choiceOf(first))
  return { from: String(first.product_id), choices: Object.fromEntries(others.map(item => [String(item.product_id), { ...choiceOf(item), reason, note: lineSays(item, choiceOf(item)).note || note }])) }
}
