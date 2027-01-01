// The held (damaged) figures of the product a Set is being written for, and what was typed over them (utils/heldStock.ts).
import { useEffect, useState } from 'react'
import { getDamagedLots } from '../../api/damagedLotsTransport.ts'
import { heldCounts, planHeld, type HeldAway, type HeldEdit, type HeldLot, type HeldStep } from '../../utils/heldStock.ts'

export type HeldEdits = Record<string, HeldEdit>

/** What a line already added had typed, so editing it shows it again. */
export function heldEditsOfLine(steps: readonly HeldStep[] | undefined): HeldEdits {
  return Object.fromEntries((steps || []).map((step) => [step.tag, { text: String(step.after), away: step.action === 'hold' ? '' : step.action }]))
}

export function useHeldStock(input: { active: boolean; productId: number; branchId: string; lotId: number | null; lotQuantity: number }) {
  const key = input.active && input.productId > 0 && Number(input.branchId) > 0 ? `${input.productId}:${Number(input.branchId)}` : ''
  const [read, setRead] = useState<{ key: string; lots: HeldLot[]; failed: boolean }>({ key: '', lots: [], failed: false })
  const [edits, setEdits] = useState<HeldEdits>({})
  const [round, setRound] = useState(0)
  useEffect(() => {
    if (!key) return undefined
    let cancelled = false
    getDamagedLots(input.productId, Number(input.branchId))
      .then((result) => { if (!cancelled) setRead({ key, lots: result?.lots || [], failed: false }) })
      .catch((error: unknown) => {
        if (cancelled) return
        console.error('[FastStockInModal] damaged pieces load failed:', error)
        setRead({ key, lots: [], failed: true })
      })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, round])

  const ready = !key || read.key === key
  const lots = key && read.key === key ? read.lots : []
  const plan = key && input.lotId != null ? planHeld({ lots, edits, lotId: input.lotId, lotQuantity: input.lotQuantity }) : null
  const rows = input.lotId == null ? [] : heldCounts(lots).map(({ tag, quantity }) => {
    const text = edits[tag]?.text ?? String(quantity)
    return { tag, quantity, text, away: edits[tag]?.away || ('' as HeldAway), lowered: text.trim() !== '' && Number(text) < quantity }
  })
  return {
    rows,
    plan,
    /** Something was typed that the held pieces must be read for first: nothing may be added without it. */
    waiting: Object.keys(edits).length > 0 && !ready,
    failed: Boolean(key) && ready && read.failed,
    typed: Object.keys(edits).length > 0,
    setText: (tag: string, text: string) => setEdits((current) => ({ ...current, [tag]: { text, away: current[tag]?.away || '' } })),
    setAway: (tag: string, away: HeldAway) => setEdits((current) => ({ ...current, [tag]: { text: current[tag]?.text, away } })),
    reset: (next: HeldEdits = {}) => setEdits(next),
    /** The server's figures may have moved (a save was tried, a line is edited again): read them again. An old count is never planned on. */
    refresh: () => { setRead({ key: '', lots: [], failed: false }); setRound((current) => current + 1) },
  }
}
