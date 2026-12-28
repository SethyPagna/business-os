// Stock that leaves by hand says what it is and why (owner, 27 Dec 2026): Count is a correction, Loss goes into the loss figures, and the Note is the person's own
// words. Nothing is chosen or written for him. The server refuses the same gaps with stock_kind_required and stock_note_required.

export type StockKind = 'count' | 'loss'
export type StockKindNoteValue = { kind: StockKind | ''; note: string }
/** What a change asks for: both, or only the note. */
export type StockKindNoteAsks = 'kind-note' | 'note'

export const EMPTY_STOCK_KIND_NOTE: StockKindNoteValue = { kind: '', note: '' }
/** Every reason field on the wire takes 512; undo puts 'Undo: ' in front of a full one. */
export const STOCK_NOTE_MAX = 500

export const readStockKind = (raw: unknown): StockKind | '' => raw === 'count' || raw === 'loss' ? raw : ''

/**
 * `from` and `to` are what the branch holds before and after a Set. Units set aside as damaged stay in the shop: they ask only the note and become a loss when they
 * are disposed of. Null: the change asks for neither (stock comes in, or a Set changes nothing).
 */
export function stockKindNoteAsks(change: { mode: 'add' | 'remove' | 'set'; from?: number; to?: number; conditionTag?: string }): StockKindNoteAsks | null {
  if (change.mode === 'add') return null
  const lowers = change.mode === 'remove' || Number(change.to) < Number(change.from)
  if (lowers) return change.conditionTag ? 'note' : 'kind-note'
  return Number(change.to) > Number(change.from) ? 'note' : null
}

export function stockKindNoteGaps(value: StockKindNoteValue, asks: StockKindNoteAsks | null): { kind: boolean; note: boolean } {
  return { kind: asks === 'kind-note' && !readStockKind(value.kind), note: asks !== null && !value.note.trim() }
}

/** The first gap, in the order the fields stand: the server's own code, which is also the key of its sentence. */
export function stockKindNoteRefusal(value: StockKindNoteValue, asks: StockKindNoteAsks | null): 'stock_kind_required' | 'stock_note_required' | null {
  const gaps = stockKindNoteGaps(value, asks)
  return gaps.kind ? 'stock_kind_required' : gaps.note ? 'stock_note_required' : null
}

/** The fields of the request. A kind chosen before the change became one that asks for none is not sent. */
export function stockKindNoteWire(value: StockKindNoteValue, asks: StockKindNoteAsks | null): { reason?: string; removal_kind?: StockKind } {
  const kind = asks === 'kind-note' ? readStockKind(value.kind) : '', note = value.note.trim().slice(0, STOCK_NOTE_MAX)
  return { ...(note ? { reason: note } : {}), ...(kind ? { removal_kind: kind } : {}) }
}
