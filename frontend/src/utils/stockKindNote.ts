// Stock that a person lowers says what it is and why (owner, A258 and A263, 27 Dec 2026). Count is a correction and no loss; Broken and Lost are losses, each with
// its own figure. The Note is the person's own words. Nothing is chosen or written for him. The server asks the same (cloudflare/src/lib/stockKindRule.ts) and
// refuses with stock_kind_required and stock_note_required.

/** A new group is one more word here, with its name (stock_kind_<word>) in both packs. */
export const STOCK_KINDS = ['count', 'broken', 'lost'] as const
export type StockKind = typeof STOCK_KINDS[number]
/** Where a count makes no sense: a merge that removes stock. */
export const LOSS_STOCK_KINDS: readonly StockKind[] = STOCK_KINDS.filter((kind) => kind !== 'count')
export type StockKindNoteValue = { kind: StockKind | ''; note: string }
/** What a change asks for: both, or only the note. */
export type StockKindNoteAsks = 'kind-note' | 'note'

export const EMPTY_STOCK_KIND_NOTE: StockKindNoteValue = { kind: '', note: '' }
/** Every reason field on the wire takes 512; undo puts 'Undo: ' in front of a full one. */
export const STOCK_NOTE_MAX = 500

export const readStockKind = (raw: unknown, offers: readonly StockKind[] = STOCK_KINDS): StockKind | '' => offers.find((kind) => kind === raw) ?? ''

/** Invisible characters (Khmer typing leaves zero-width spaces) are not a note: the server's own rule. */
const isBlank = (text: string): boolean => text.replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, '') === ''

/**
 * `from` and `to` are what the branch holds before and after a Set. Units set aside as damaged stay in the shop: they ask only the note and become Broken when they
 * are disposed of. Null: the change asks for neither (stock comes in, or a Set changes nothing).
 */
export function stockKindNoteAsks(change: { mode: 'add' | 'remove' | 'set'; from?: number; to?: number; conditionTag?: string }): StockKindNoteAsks | null {
  if (change.mode === 'add') return null
  const lowers = change.mode === 'remove' || Number(change.to) < Number(change.from)
  if (lowers) return change.conditionTag ? 'note' : 'kind-note'
  return Number(change.to) > Number(change.from) ? 'note' : null
}

/** What the server said is missing in a line it refused by the rule. */
export type StockRuleAsk = 'kind' | 'note' | 'date'
const STOCK_RULE_REFUSALS: Record<string, StockRuleAsk> = { stock_kind_required: 'kind', stock_note_required: 'note', stock_date_required: 'date', stock_new_date_not_allowed: 'date' }

/**
 * A refusal by the rule, or null. It comes before the first write, and an answer the server has saved is given again before the rule is asked: nothing was
 * written under this request's id. Every other failure may have moved stock.
 */
export function stockRuleAsk(error: unknown): StockRuleAsk | null {
  return STOCK_RULE_REFUSALS[String((error as { code?: unknown } | null)?.code ?? '')] ?? null
}

/** The page's own answer, or more where the server asked for more: this page can hold an older stock figure and take a lowered Set for a raise. */
export function withServerAsk(asks: StockKindNoteAsks | null, asked: readonly StockRuleAsk[] | undefined): StockKindNoteAsks | null {
  if (asked?.includes('kind')) return 'kind-note'
  return asks ?? (asked?.includes('note') ? 'note' : null)
}

export function stockKindNoteGaps(value: StockKindNoteValue, asks: StockKindNoteAsks | null, offers: readonly StockKind[] = STOCK_KINDS): { kind: boolean; note: boolean } {
  return { kind: asks === 'kind-note' && !readStockKind(value.kind, offers), note: asks !== null && isBlank(value.note) }
}

/** The first gap, in the order the fields stand: the server's own code, which is also the key of its sentence. */
export function stockKindNoteRefusal(value: StockKindNoteValue, asks: StockKindNoteAsks | null, offers: readonly StockKind[] = STOCK_KINDS): 'stock_kind_required' | 'stock_note_required' | null {
  const gaps = stockKindNoteGaps(value, asks, offers)
  return gaps.kind ? 'stock_kind_required' : gaps.note ? 'stock_note_required' : null
}

/** The fields of the request. A kind chosen before the change became one that asks for none is not sent. */
export function stockKindNoteWire(value: StockKindNoteValue, asks: StockKindNoteAsks | null, offers: readonly StockKind[] = STOCK_KINDS): { reason?: string; removal_kind?: StockKind } {
  const kind = asks === 'kind-note' ? readStockKind(value.kind, offers) : '', note = isBlank(value.note) ? '' : value.note.trim().slice(0, STOCK_NOTE_MAX)
  return { ...(note ? { reason: note } : {}), ...(kind ? { removal_kind: kind } : {}) }
}
