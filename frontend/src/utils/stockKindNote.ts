// Stock that a person lowers says why (owner, A263 and A274, 28 Dec 2026): a saved Reason, and a Note in the person's own words. Nothing is chosen or written for
// him. What a reason counts as is marked once by an administrator (Manage reasons) and looked up by the server (cloudflare/src/lib/stockKindRule.ts): a page never
// sends it. The server asks the same as this file and refuses with stock_reason_required and stock_note_required.

/** What a removal is in the records: Count is a correction and no loss, Broken and Lost are losses. Its name is stock_kind_<word> in both packs. */
export const STOCK_KINDS = ['count', 'broken', 'lost'] as const
export type StockKind = typeof STOCK_KINDS[number]
/** What an administrator can mark a saved reason as (`counts_as`); null is a reason nobody has marked. */
export const STOCK_REASON_MARKS = ['none', 'broken', 'lost'] as const
export type StockReasonMark = typeof STOCK_REASON_MARKS[number]
export const readStockReasonMark = (raw: unknown): StockReasonMark | null => STOCK_REASON_MARKS.find((mark) => mark === raw) ?? null

/** `reason` is the label of a saved reason. */
export type StockKindNoteValue = { reason: string; note: string }
/** What a change asks for: both, or only the note. */
export type StockKindNoteAsks = 'reason-note' | 'note'

export const EMPTY_STOCK_KIND_NOTE: StockKindNoteValue = { reason: '', note: '' }
/** The server takes 512 for the note, without the reason it writes in front; undo puts 'Undo: ' in front of a full one. */
export const STOCK_NOTE_MAX = 500

/** The reasons every shop starts with, in the reader's language. The stored word stays as it is. */
const FIRST_REASONS: Record<string, [key: string, fallback: string]> = {
  broken: ['stock_kind_broken', 'Broken'], expired: ['expired', 'Expired'], 'return damaged': ['stock_reason_return_damaged', 'Return damaged'],
  missing: ['stock_reason_missing', 'Missing'], correction: ['stock_reason_correction', 'Correction'],
  'tester, sample or gift': ['stock_reason_tester_gift', 'Tester, sample or gift'],
  // Not a saved reason: what the server writes for units only a received date held (cloudflare/src/lib/stockLotAdjustment.ts).
  count: ['stock_kind_count', 'Count'],
}
/** A saved reason, or a record's "reason: note", in the reader's language. */
export function stockReasonWords(text: string, tr: (key: string, fallback: string) => string): string {
  const end = text.indexOf(': '), label = end < 0 ? text : text.slice(0, end), known = FIRST_REASONS[label.trim().toLowerCase()]
  return known ? tr(...known) + text.slice(label.length) : text
}

/** Invisible characters (Khmer typing leaves zero-width spaces) are not a note: the server's own rule. */
const isBlank = (text: string): boolean => text.replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, '') === ''

/**
 * `from` and `to` are what the branch holds before and after a Set. Units set aside as damaged stay in the shop: they ask only the note and become Broken when they
 * are disposed of. Null: the change asks for neither (stock comes in, or a Set changes nothing).
 */
export function stockKindNoteAsks(change: { mode: 'add' | 'remove' | 'set'; from?: number; to?: number; conditionTag?: string }): StockKindNoteAsks | null {
  if (change.mode === 'add') return null
  const lowers = change.mode === 'remove' || Number(change.to) < Number(change.from)
  if (lowers) return change.conditionTag ? 'note' : 'reason-note'
  return Number(change.to) > Number(change.from) ? 'note' : null
}

/** What the server said is missing in a line it refused by the rule. */
export type StockRuleAsk = 'reason' | 'note' | 'date'
const STOCK_RULE_REFUSALS: Record<string, StockRuleAsk> = { stock_reason_required: 'reason', stock_note_required: 'note', stock_date_required: 'date', stock_new_date_not_allowed: 'date' }

/**
 * A refusal by the rule, or null. It comes before the first write, and an answer the server has saved is given again before the rule is asked: nothing was
 * written under this request's id. Every other failure may have moved stock.
 */
export function stockRuleAsk(error: unknown): StockRuleAsk | null {
  return STOCK_RULE_REFUSALS[String((error as { code?: unknown } | null)?.code ?? '')] ?? null
}

/** The page's own answer, or more where the server asked for more: this page can hold an older stock figure and take a lowered Set for a raise. */
export function withServerAsk(asks: StockKindNoteAsks | null, asked: readonly StockRuleAsk[] | undefined): StockKindNoteAsks | null {
  if (asked?.includes('reason')) return 'reason-note'
  return asks ?? (asked?.includes('note') ? 'note' : null)
}

export function stockKindNoteGaps(value: StockKindNoteValue, asks: StockKindNoteAsks | null): { reason: boolean; note: boolean } {
  return { reason: asks === 'reason-note' && isBlank(value.reason), note: asks !== null && isBlank(value.note) }
}

/** The first gap, in the order the fields stand: the server's own code, which is also the key of its sentence. */
export function stockKindNoteRefusal(value: StockKindNoteValue, asks: StockKindNoteAsks | null): 'stock_reason_required' | 'stock_note_required' | null {
  const gaps = stockKindNoteGaps(value, asks)
  return gaps.reason ? 'stock_reason_required' : gaps.note ? 'stock_note_required' : null
}

/** The fields of the request: `reason` on the wire is the note. A reason chosen before the change became one that asks for none is not sent. */
export function stockKindNoteWire(value: StockKindNoteValue, asks: StockKindNoteAsks | null): { reason?: string; stock_reason?: string } {
  const note = isBlank(value.note) ? '' : value.note.trim().slice(0, STOCK_NOTE_MAX)
  return { ...(note ? { reason: note } : {}), ...(asks === 'reason-note' && !isBlank(value.reason) ? { stock_reason: value.reason } : {}) }
}
