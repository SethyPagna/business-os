// The one length limit every stock-movement reason writer enforces.
//
// Measured in CODE UNITS (reason.length), never in UTF-8 bytes. Khmer is three
// bytes per character, so a byte budget refuses a 167-character Khmer reason
// while accepting a 500-character English one -- and that is exactly what
// happened: the session wire measured bytes (lib/stockSession.ts's text()
// budget, which answered request_too_large) while POST /api/inventory/adjust,
// POST /api/batches and PATCH /movements/:id/reason counted characters. One
// number, one measure, one error code on all four.
//
// 512 rather than the 500 the input box stops at, because a reason is not
// always written as typed: Inventory.tsx's undo/redo prepends 'Undo: ' /
// 'Redo: ' (six characters) to the original reason, so a maximum-length reason
// has to survive that or its own undo is refused by the same wire that
// accepted it.
export const STOCK_REASON_MAX_LENGTH = 512

export function stockReasonTooLong(reason: unknown): boolean {
  return typeof reason === 'string' && reason.length > STOCK_REASON_MAX_LENGTH
}

// The shop's list of reasons (settings.inventory_saved_reasons) and what each one does (owner, A274, 28 Dec 2026): staff choose a reason, an administrator
// says once whether it is a loss, and the server decides from that. No imports: every stock writer and its test loads this file.

/** What removed stock with this reason is: no loss, broken goods or lost goods. */
export const REASON_MARKS = ['none', 'broken', 'lost'] as const
export type ReasonMark = typeof REASON_MARKS[number]
/** `counts_as` belongs to type adjust alone. Null: nobody has said it yet, so a removal with this reason waits for the administrator, "not sorted". */
export type InventoryReason = { type: string; label: string; counts_as?: ReasonMark | null }

/** The first list, for what a shop does not have yet. It is there as long as no reason has a mark, so nobody ever faces an empty list. */
const FIRST_REASONS: InventoryReason[] = [
  { type: 'adjust', label: 'Broken', counts_as: 'broken' },
  { type: 'adjust', label: 'Expired', counts_as: 'broken' },
  { type: 'adjust', label: 'Return damaged', counts_as: 'broken' },
  { type: 'adjust', label: 'Missing', counts_as: 'lost' },
  { type: 'adjust', label: 'Tester, sample or gift', counts_as: 'lost' },
  { type: 'adjust', label: 'Correction', counts_as: 'none' },
]

const wordsOf = (text: unknown): string => (typeof text === 'string' ? text.trim().toLowerCase() : '')

/** The list in its stored form. `counts_as` stays only where the field was there: a page that does not know it must not clear it. */
export function normalizeReasons(raw: unknown): InventoryReason[] {
  const seen = new Set<string>()
  const normalized: InventoryReason[] = []
  for (const entry of Array.isArray(raw) ? raw as Array<Record<string, unknown> | null> : []) {
    const type = String(entry?.type || 'adjust').trim().toLowerCase()
    const label = String(entry?.label || '').trim()
    const key = `${type}:${label.toLowerCase()}`
    if (!label || seen.has(key)) continue
    seen.add(key)
    const mark = entry?.counts_as
    normalized.push({ type, label, ...(type === 'adjust' && (mark === null || REASON_MARKS.some((known) => known === mark)) ? { counts_as: mark as ReasonMark | null } : {}) })
  }
  return normalized.sort((a, b) => (a.type === b.type ? a.label.localeCompare(b.label) : a.type.localeCompare(b.type)))
}

/** The list in force, from the stored text. */
export function savedReasons(stored: string | null | undefined): InventoryReason[] {
  let items: InventoryReason[] = []
  try { items = normalizeReasons(JSON.parse(stored || '[]')) } catch { items = [] }
  // The shop's own reason comes first, so a first one never replaces it.
  const all = items.some((item) => item.counts_as) ? items : normalizeReasons([...items, ...FIRST_REASONS])
  return all.map((item) => (item.type === 'adjust' ? { ...item, counts_as: item.counts_as ?? null } : item))
}

export async function readReasons(db: { prepare(sql: string): { get<T>(params: Record<string, unknown>): Promise<T | null | undefined> } }): Promise<InventoryReason[]> {
  return savedReasons((await db.prepare("SELECT value FROM settings WHERE key = 'inventory_saved_reasons' LIMIT 1").get<{ value: string }>({}))?.value)
}

/** The saved reason a person chose, by its label. */
export function reasonNamed(reasons: readonly InventoryReason[], label: unknown): InventoryReason | null {
  const words = wordsOf(label)
  return (words && reasons.find((item) => item.type === 'adjust' && wordsOf(item.label) === words)) || null
}

/** The saved reason a stored text starts with: "Expired", "Expired: note", "Expired (Set to 3)", also after what a writer puts in front of it. The longest label wins. */
export function reasonOfText(reasons: readonly InventoryReason[], text: unknown): InventoryReason | null {
  // "Redo: Expired: note" and "Inventory check approved: counted 4. Expired: note".
  const words = wordsOf(text).replace(/^(redo: )+/, '').replace(/^inventory check approved: .*?\. /, '')
  const startsWith = (label: string) => words === label || words.startsWith(`${label}:`) || words.startsWith(`${label} (`)
  return reasons.filter((item) => item.type === 'adjust' && startsWith(wordsOf(item.label)))
    .sort((a, b) => b.label.length - a.label.length)[0] ?? null
}

/** A count keeps the counter's reason in one text, "Expired: note". Split for the page: the saved reason it starts with, and the note
 * alone. An old free text, or a reason renamed or deleted since, has no saved reason and is all note. */
export function splitCountReason(reasons: readonly InventoryReason[], text: unknown): { stock_reason: string | null; note: string | null } {
  const whole = typeof text === 'string' ? text.trim() : ''
  const found = reasonOfText(reasons, whole), label = found ? found.label.trim() : ''
  if (found && whole.toLowerCase() === label.toLowerCase()) return { stock_reason: found.label, note: null }
  if (found && whole.toLowerCase().startsWith(`${label.toLowerCase()}:`)) return { stock_reason: found.label, note: whole.slice(label.length + 1).trim() || null }
  return { stock_reason: null, note: whole || null }
}

/** The shop's list as one statement, for a reader that adds it to a batch it already sends. */
export const SAVED_REASONS_SQL = "SELECT value FROM settings WHERE key = 'inventory_saved_reasons' LIMIT 1"

/** A count's text for a person who does not see stock. A saved reason is asked only of a lower figure, so its label would tell which way the count differs: the words alone. */
export function unlabelledCountText(reasons: readonly InventoryReason[], text: string | null): string | null {
  const said = splitCountReason(reasons, text)
  return said.stock_reason ? said.note : text
}

/** The list a save writes. A mark is taken only from an administrator who sent one; everybody else, and a page that does not know the field, keeps the mark in force. */
export function reasonsToSave(raw: unknown, inForce: readonly InventoryReason[], mayMark: boolean): InventoryReason[] {
  return normalizeReasons(raw).map((item) => (item.type !== 'adjust' ? item
    : { type: item.type, label: item.label, counts_as: mayMark && item.counts_as !== undefined ? item.counts_as : reasonNamed(inForce, item.label)?.counts_as ?? null }))
}

export const REASON_ADMIN_ONLY = {
  error: 'Only an administrator can change this reason. មានតែអ្នកគ្រប់គ្រងប៉ុណ្ណោះដែលអាចប្តូរមូលហេតុនេះបាន។',
  code: 'stock_reason_admin_only',
}
/**
 * Whether every reason with a mark is still there, with the same mark. Only an administrator may rename or delete one (owner, 28 Dec 2026): otherwise "Correction", renamed to
 * the name of a loss reason that was renamed before it, would take that loss out of the figures.
 */
export function keepsMarkedReasons(before: readonly InventoryReason[], saved: readonly InventoryReason[]): boolean {
  const after = savedReasons(JSON.stringify(saved))
  return before.every((item) => !item.counts_as || reasonNamed(after, item.label)?.counts_as === item.counts_as)
}

/** For the History line: every reason whose mark is another one than before, and every marked one that is gone, so a renamed one shows both names. */
export function markHistory(before: readonly InventoryReason[], after: readonly InventoryReason[]): { marks?: string } {
  const adjust = (items: readonly InventoryReason[]) => items.filter((item) => item.type === 'adjust')
  const changes = [
    ...adjust(before).flatMap((item) => (item.counts_as && !reasonNamed(after, item.label) ? [`${item.label}: ${item.counts_as} -> removed`] : [])),
    ...adjust(after).flatMap((item) => {
      const was = reasonNamed(before, item.label)
      return (was?.counts_as ?? null) === (item.counts_as ?? null) ? [] : [`${item.label}: ${was ? was.counts_as ?? 'not set' : 'new'} -> ${item.counts_as ?? 'not set'}`]
    }),
  ]
  return changes.length ? { marks: changes.join('; ') } : {}
}
