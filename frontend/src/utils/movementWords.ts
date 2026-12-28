// The one place that turns a stored movement reason into words a person can use (owner, 27 Dec 2026). The stored record
// stays as it is; only what is shown and exported changes, old lines included.

import { stockReasonWords } from './stockKindNote.ts'

type Translate = ((key: string) => string | undefined) | undefined

const FILE_IMPORT = /^Unified stock import ([^\s,]+), (?:group .*?(?:, |$))?(?:row \d+)?/
const OLD_LIST_MATCH = /^Authoritative Item Export reconciliat.*?( \+\d+)?$/i
const STATUS_CHANGE = /^Sale status changed from (\w+) to (\w+)/
const STATUS_REVERTED = /^(Sale cancellation reverted \(back to )(\w+)\)/
// The pack's status words carry a symbol for other places; a sentence does without it.
const DECORATION = /^[^\p{L}\p{N}]+/u
const STATUS_ENGLISH: Record<string, string> = {
  completed: 'Completed', awaiting_payment: 'Not Paid', awaiting_delivery: 'Awaiting Delivery',
  cancelled: 'Cancelled', partial_return: 'Partial Return', returned: 'Returned',
}

function word(t: Translate, key: string, fallback: string): string {
  const value = t?.(key)
  return value && value !== key ? value : fallback
}

const statusWord = (t: Translate, status: string): string => (
  STATUS_ENGLISH[status] ? word(t, `status_${status}`, STATUS_ENGLISH[status]).replace(DECORATION, '') : status
)

// The server's own two sentences that carry an internal number (lib/stockRevert.ts, routes/batches.ts).
const REVERT = /^Revert of #\d+(?: \([a-z_]+\)|: ([\s\S]*))?$/
const BY_DATE_NUMBER = /^Quantity correction \(received date #\d+\)/

/** What a person typed behind a revert's own sentence; '' when there is nothing. */
export const revertedReason = (reason: unknown): string => REVERT.exec(String(reason ?? ''))?.[1] || ''

/** `undone` is the word for the type of the record taken back, where the caller knows it. */
export function movementReasonWords(reason: unknown, t: Translate, undone = ''): string {
  const stored = String(reason ?? '')
  const revert = REVERT.exec(stored)
  if (revert) {
    const what = undone || (revert[1] ? movementReasonWords(revert[1], t) : '')
    return what ? word(t, 'reason_undo_of', 'Undo of: {what}').replace('{what}', what) : word(t, 'undo', 'Undo')
  }
  if (BY_DATE_NUMBER.test(stored)) return word(t, 'reason_quantity_correction', 'Quantity correction') + stored.replace(BY_DATE_NUMBER, '')
  const changed = STATUS_CHANGE.exec(stored)
  if (changed) {
    return word(t, 'reason_sale_status', 'Status {from} → {to}')
      .replace('{from}', statusWord(t, changed[1]))
      .replace('{to}', statusWord(t, changed[2])) + stored.slice(changed[0].length)
  }
  if (STATUS_REVERTED.test(stored)) {
    return stored.replace(STATUS_REVERTED, (_all, _lead, status: string) => (
      word(t, 'reason_sale_uncancelled', 'Cancellation undone ({status})').replace('{status}', statusWord(t, status))
    ))
  }
  if (FILE_IMPORT.test(stored)) return word(t, 'reason_file_import', 'Imported from a file') + stored.replace(FILE_IMPORT, '')
  const matched = OLD_LIST_MATCH.exec(stored)
  // " +2" is a group's count of further reasons, not part of the stored text.
  if (matched) return word(t, 'reason_old_list_match', "Matched with the old system's list") + (matched[1] || '')
  return stockReasonWords(stored, (key, fallback) => word(t, key, fallback))
}

/** The import's own number, for the opened line only; '' for every other reason. */
export function movementImportId(reason: unknown): string {
  return FILE_IMPORT.exec(String(reason ?? ''))?.[1] || ''
}
