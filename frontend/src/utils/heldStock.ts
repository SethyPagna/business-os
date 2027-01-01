// Held (damaged, expired, ...) pieces on a Set (owner, 1 Jan 2027). "Set to" counts the good pieces of one received date;
// the held figure counts the pieces kept apart at the branch. Changing the held figure is a step of its own, sent just
// before the Set: more held = taken from that date and kept apart; fewer = thrown away, or put back on sale, which the
// server does oldest first, each piece onto its own date (lib/damagedLotActions.ts). This plans the same order, so the
// Set that follows can be pinned to the exact figure it will find.

export type HeldLot = { batch_id: number | null; quantity_remaining: number; condition_tag?: string | null }
export type HeldAway = '' | 'dispose' | 'restore'
/** What was typed for one condition; a condition not touched has no entry. */
export type HeldEdit = { text?: string; away: HeldAway }
export type HeldStep = { tag: string; action: 'hold' | 'dispose' | 'restore'; quantity: number; before: number; after: number }
export type HeldPlan = {
  steps: HeldStep[]
  /** How the chosen date's own figure changes before the Set. */
  lotShift: number
  /** How the branch's sellable figure changes before the Set. */
  branchShift: number
  /** The same shift for every date a piece goes back to. */
  lotShifts: Map<number, number>
  /** 'number': not a whole number. 'choose': thrown away or back to stock not chosen. 'too_many': the date has fewer to keep apart. */
  problem: { code: 'number' | 'choose' | 'too_many'; tag: string; max?: number } | null
}

const heldTagOf = (lot: HeldLot): string => lot.condition_tag || 'damaged'

/** One figure per condition held at the branch, in the order the held lots come (oldest first). */
export function heldCounts(lots: readonly HeldLot[]): Array<{ tag: string; quantity: number }> {
  const counts = new Map<string, number>()
  for (const lot of lots) {
    const quantity = Number(lot.quantity_remaining) || 0
    if (quantity > 0) counts.set(heldTagOf(lot), (counts.get(heldTagOf(lot)) || 0) + quantity)
  }
  return [...counts].map(([tag, quantity]) => ({ tag, quantity }))
}

export function planHeld(input: { lots: readonly HeldLot[]; edits: Record<string, HeldEdit>; lotId: number | null; lotQuantity: number }): HeldPlan {
  const plan: HeldPlan = { steps: [], lotShift: 0, branchShift: 0, lotShifts: new Map(), problem: null }
  const back: HeldStep[] = [], thrown: HeldStep[] = [], held: HeldStep[] = []
  const shift = (batchId: number, by: number) => plan.lotShifts.set(batchId, (plan.lotShifts.get(batchId) || 0) + by)
  for (const { tag, quantity } of heldCounts(input.lots)) {
    const edit = input.edits[tag]
    if (!edit || edit.text == null) continue
    const text = edit.text.trim()
    const next = /^\d+$/.test(text) ? Number(text) : Number.NaN
    if (!Number.isSafeInteger(next)) { plan.problem = { code: 'number', tag }; return plan }
    if (next === quantity) continue
    const step = { tag, quantity: Math.abs(next - quantity), before: quantity, after: next }
    if (next > quantity) { held.push({ ...step, action: 'hold' }); continue }
    if (!edit.away) { plan.problem = { code: 'choose', tag }; return plan }
    if (edit.away === 'dispose') { thrown.push({ ...step, action: 'dispose' }); continue }
    back.push({ ...step, action: 'restore' })
    let left = step.quantity
    for (const lot of input.lots) {
      if (left <= 0) break
      if (heldTagOf(lot) !== tag) continue
      const take = Math.min(Number(lot.quantity_remaining) || 0, left)
      if (take <= 0) continue
      left -= take
      plan.branchShift += take
      if (lot.batch_id != null) shift(Number(lot.batch_id), take)
    }
  }
  // Back to stock first: a piece put back on this date can be one of those now kept apart.
  plan.steps = [...back, ...thrown, ...held]
  const toKeep = held.reduce((sum, step) => sum + step.quantity, 0)
  if (toKeep > 0) {
    if (input.lotId == null) { plan.problem = { code: 'too_many', tag: held[0].tag, max: 0 }; return plan }
    const available = input.lotQuantity + (plan.lotShifts.get(input.lotId) || 0)
    if (toKeep > available) { plan.problem = { code: 'too_many', tag: held[0].tag, max: Math.max(0, available) }; return plan }
    shift(input.lotId, -toKeep)
    plan.branchShift -= toKeep
  }
  plan.lotShift = input.lotId == null ? 0 : plan.lotShifts.get(input.lotId) || 0
  return plan
}
