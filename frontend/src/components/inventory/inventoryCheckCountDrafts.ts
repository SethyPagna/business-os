import type { InventoryCheckSubmission } from '../../api/inventoryChecksTransport.ts'
import type { ListDraft } from './InventoryCheckListRows.tsx'

/** A typed count as the page holds it, plus the `check_at` the row showed when it last changed (judged on restore, never against the device clock). */
export type CountDraftEntry = ListDraft & { name: string; seen: number | null; checkAt?: string | null }
export type PendingSubmission = { requestId: string; lines: InventoryCheckSubmission['lines']; left: number; taskId?: string }
/** Version 1 still, so a page that was rolled back reads the counts and does not clear them; `totals` says a count is a typed total, never a sum of dates. */
export type StoredCountDraft = { v: 1; totals: true; entries: Record<string, CountDraftEntry & { checkAt: string | null }>; pending?: PendingSubmission }

/** One key per branch and task (or the plain list); the device store adds origin, server, organization and user. */
export const countDraftBaseKey = (branchId: string, taskId: string): string => `inventory-check-counts_${branchId}_${taskId || 'list'}`

/** What to write for the page's drafts, or null when there is nothing to keep (the caller clears the key). */
export function serializeCountDraft(drafts: Readonly<Record<string, CountDraftEntry>>, pending: PendingSubmission | null): StoredCountDraft | null {
  const entries: StoredCountDraft['entries'] = {}
  for (const [id, entry] of Object.entries(drafts)) entries[id] = { ...entry, checkAt: entry.checkAt ?? null }
  if (!Object.keys(entries).length && !pending) return null
  return { v: 1, totals: true, entries, ...(pending ? { pending } : {}) }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** The stored record as drafts, dropping anything that is not the shape this page wrote (a hand-edited or older record never reaches the list). */
export function parseCountDraft(raw: unknown): StoredCountDraft | null {
  if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.entries)) return null
  const entries: StoredCountDraft['entries'] = {}
  for (const [id, value] of Object.entries(raw.entries)) {
    if (!/^\d+$/.test(id) || !isRecord(value)) continue
    if (typeof value.count !== 'string' || typeof value.note !== 'string' || typeof value.name !== 'string' || typeof value.selected !== 'boolean' || typeof value.checked !== 'boolean') continue
    if (value.seen !== null && !(typeof value.seen === 'number' && Number.isFinite(value.seen))) continue
    // A record without `totals` wrote the SUM of the typed dates as the count. That is not a total anybody typed: the dates are kept and the total is asked for.
    const summed = raw.totals !== true && isRecord(value.lots) && Object.keys(value.lots).length > 0
    entries[id] = { ...value, ...(summed ? { count: '', checked: false } : {}), checkAt: typeof value.checkAt === 'string' ? value.checkAt : null } as StoredCountDraft['entries'][string]
  }
  const pending = isRecord(raw.pending) && typeof raw.pending.requestId === 'string' && Array.isArray(raw.pending.lines) && typeof raw.pending.left === 'number'
    ? raw.pending as unknown as PendingSubmission : undefined
  return { v: 1, totals: true, entries, ...(pending ? { pending } : {}) }
}

/**
 * Which restored entries still stand. A product counted (anywhere) after the entry was typed shows a different `check_at` now: its draft is dropped. A product with no
 * count at all, or the same one, keeps its draft. `latest` holds the server's `check_at` per product the screen or the overlay knows; a product it does not name has none.
 */
export function judgeRestored(entries: StoredCountDraft['entries'], latest: ReadonlyMap<number, string | null | undefined>): { kept: Record<string, CountDraftEntry>; dropped: string[] } {
  const kept: Record<string, CountDraftEntry> = {}
  const dropped: string[] = []
  for (const [id, entry] of Object.entries(entries)) {
    const now = latest.get(Number(id)) ?? null
    if (now !== null && now !== entry.checkAt) dropped.push(id)
    else kept[id] = entry
  }
  return { kept, dropped }
}

/** The refusal `inventory_check_stock_changed`: every typed figure stays, only the checked marks go, and the products the server named are marked so the row shows the stock now beside the figure. */
export function markStockMoved<T extends CountDraftEntry>(drafts: Readonly<Record<string, T>>, named: ReadonlySet<number>): Record<string, T> {
  return Object.fromEntries(Object.entries(drafts).map(([id, entry]) => [id, named.has(Number(id)) ? { ...entry, checked: false, stockMoved: true } : entry.checked ? { ...entry, checked: false } : entry]))
}

/** A change to a draft keeps the "stock moved" mark only when it touches nothing but what explains the count: typing, matching or clearing the count is the counter's answer to the new stock. */
const EXPLAINS = new Set(['note', 'kind', 'found'])
export const keepsMovedMark = (change: Readonly<Record<string, unknown>>): boolean => { const keys = Object.keys(change); return keys.length > 0 && keys.every(key => EXPLAINS.has(key)) }

/** The selected entries still waiting for the counter to confirm a figure against the stock now. */
export const movedAwaitingConfirmation = (drafts: Readonly<Record<string, CountDraftEntry>>): string[] => Object.entries(drafts).filter(([, entry]) => entry.selected && entry.stockMoved === true).map(([id]) => id)
