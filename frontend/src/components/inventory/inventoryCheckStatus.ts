// What the one status icon of an Inventory Check row says. Pure: the row draws the icon, this decides which one and what its tooltip reads.
//
// A product row is in one of three moments, read from the product's latest count at the branch: not counted, waiting for approval, or checked. There is no "Checked OK" and no "Differs" on the list:
// whether a count differed is shown by the figures (Before, Now, Counted), not by a status word. While a person has typed or ticked something that is not submitted yet the icon shows what that draft
// will be (matches stock, differs from stock, still needs a count). Nothing is ticked by default.
import type { InventoryCheckListMoment } from '../../types/inventoryChecks.ts'
import { stockReasonWords } from '../../utils/stockKindNote.ts'
import { lotTotals, type CountCheck, type LotDraft } from './inventoryCheckLots.ts'

export type RowStatusKind = InventoryCheckListMoment | 'pending' | 'draft_ok' | 'draft_issue' | 'draft_empty' | 'draft_counted'

/** The words of every kind that has any: translation keys with their English fallbacks. A checked row has no word (its name is the whole label). */
export const ROW_STATUS_WORDS: Record<Exclude<RowStatusKind, 'checked'>, { key: string; fallback: string }> = {
  not_checked: { key: 'inventory_check_status_not_checked', fallback: 'Not checked' },
  in_check: { key: 'inventory_check_status_in_check', fallback: 'In check' },
  waiting: { key: 'inventory_check_approval_pending', fallback: 'Attention!' },
  pending: { key: 'inventory_check_approval_pending', fallback: 'Attention!' },
  draft_ok: { key: 'inventory_check_status_draft_ok', fallback: 'Matches stock · not submitted yet' },
  draft_issue: { key: 'inventory_check_status_draft_issue', fallback: 'Differs from stock · not submitted yet' },
  draft_empty: { key: 'inventory_check_status_draft_empty', fallback: 'Enter the count · not submitted yet' },
  draft_counted: { key: 'inventory_check_status_draft_counted', fallback: 'Counted · not submitted yet' },
}

/** The sentence the server records for a differing count that came with no note; no page shows it. */
export const DEFAULT_COUNT_NOTE = 'Count differs from stock'
/** What a count's record says of its difference, in the reader's language; nothing for the server's own sentence. */
export const countReasonWords = (text: string | null | undefined, tr: (key: string, fallback: string) => string): string =>
  !text || text === DEFAULT_COUNT_NOTE ? '' : stockReasonWords(text, tr)

/** The moment a recorded status and its approval make: an ok or issue count is waiting while its approval waits, else checked (an old count has no approval and is checked). */
export function momentOf(recorded: unknown, approval?: unknown): InventoryCheckListMoment | null {
  if (recorded === 'not_checked' || recorded === 'in_check') return recorded
  if (recorded === 'ok' || recorded === 'issue') return approval === 'waiting' ? 'waiting' : 'checked'
  return null
}

export type RowStatusInput = {
  recorded: unknown
  /** The approval of the latest count: 'waiting' makes the row a waiting one. */
  approval?: unknown
  /** A count of this product waits for an approver (ic_fix_stock). */
  pending?: boolean
  /** The viewer's own unsubmitted entry for the row, or undefined when there is none. */
  draft?: { selected: boolean; count: string; lots?: LotDraft } | undefined
  /** The stock the draft is compared with: undefined when the viewer may not see it (nothing to compare). */
  stock?: number | null
  /** countCheck of a draft with typed dates: only it may say such a draft matches or differs. */
  check?: CountCheck | null
}

const COUNT_EPSILON = 1e-9

/** The kind of icon one row wears, or null when the row has no status to show (a family header, or no branch chosen). A draft wins over the recorded status; a pending approval wins over the recorded one. */
export function rowStatusKind({ recorded, approval, pending, draft, stock, check }: RowStatusInput): RowStatusKind | null {
  if (draft?.selected) {
    const dated = lotTotals(draft.lots)
    const text = draft.count.trim()
    const counted = text !== '' && /^\d*(?:\.\d*)?$/.test(text) && Number.isFinite(Number(text)) ? Number(text) : null
    if (counted === null || !dated.valid) return 'draft_empty'
    if (dated.dates > 0 && (check?.kind === 'missing' || check?.kind === 'too_many' || check?.kind === 'left')) return 'draft_empty'
    if (typeof stock !== 'number' || !Number.isFinite(stock)) return 'draft_counted'
    if (dated.dates > 0) {
      if (check?.kind !== 'done') return 'draft_counted'
      return Math.abs(check.difference) <= COUNT_EPSILON && !check.datesDiffer ? 'draft_ok' : 'draft_issue'
    }
    return Math.abs(counted - stock) <= COUNT_EPSILON ? 'draft_ok' : 'draft_issue'
  }
  if (pending === true) return 'pending'
  return momentOf(recorded, approval)
}

/** A draft kind (not submitted yet) rather than a recorded one. */
export const isDraftKind = (kind: RowStatusKind): boolean => kind.startsWith('draft_')
