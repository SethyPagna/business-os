import { canEditAcquisitionCosts } from './acquisitionCostAccess'
import { getActionTier, type PermissionUser } from './permissions'
import { REMOVAL_KINDS, type LossKind, type RemovalKind } from './removalLosses'
import { STOCK_REASON_MAX_LENGTH, readReasons, reasonNamed, reasonOfText, stockReasonTooLong, type InventoryReason } from './stockReason'

/**
 * The one rule for a person who corrects a stock figure (owner, A258, A263 and A274, 27 and 28 Dec 2026). Every writer that lowers stock or sets a figure asks it before its first write.
 *   Lower:  a reason from the shop's list and a Note. Nothing is chosen or written for the person. What the reason counts as (no loss, broken, lost) an administrator
 *           has said once in the list (lib/stockReason.ts); the server stores it as removal_kind, and no page can send it.
 *   Higher: a Note and the received date, an existing one, or a new one from a person who may add stock with cost.
 * Sales, transfers, returns, receipts, undo, redo and revert are not corrections and do not ask it; undo and redo carry the kind their row has.
 * The page sends the reason as `stock_reason` (its label) and the Note as `reason`. Stored is "Reason: note".
 */
export type StockCorrection = {
  /** The figure the person sees and the figure they want: the branch total, or one received date where only that one is changed. */
  before: number
  after: number
  /** Not sent at all: an older page, whose one text is taken when it is a saved reason or starts with one ("Expired: note"). */
  stock_reason?: unknown
  reason?: unknown
  /** Stock a merge writes off is gone, so a reason that is no loss is refused. */
  mustBeLoss?: boolean
  /** The screen's own kind, where the person is not asked: 'broken' for disposing damaged stock, 'count' for a dated count, null for units set aside as damaged. */
  fixedKind?: RemovalKind | null
  /** Units move between received dates: a lowered date is then a count, unless the total goes down. */
  movesBetweenDates?: boolean
  /** For a higher figure: the received date the units go to. */
  receivedDate?: 'existing' | 'new' | null
  /** An approved count: its text is stored as it is sent, because its readers know it by its first words. */
  textAsSent?: boolean
}

export type StockCorrectionRefusal = { ok: false; status: 400 | 403; body: { error: string; code: string } }
/** `removalKind` is what every lowered row stores: null when nobody has said what the reason counts as ("not sorted"), and for a raised row. `text` is the reason it stores. */
export type StockCorrectionAnswer = { ok: true; removalKind: RemovalKind | null; text: string } | StockCorrectionRefusal

const refuse = (status: 400 | 403, code: string, error: string): StockCorrectionRefusal => ({ ok: false, status, body: { error, code } })

/** The group an administrator gives an old loss (lib/lossSorting.ts), or the refusal that names the choices. */
export function chosenKind(value: unknown): RemovalKind | StockCorrectionRefusal {
  return REMOVAL_KINDS.find((kind) => kind === value)
    ?? refuse(400, 'stock_kind_required', 'Choose Count, Broken or Lost. If this page has no such choice, reload it. ជ្រើសរើស រាប់, ខូច ឬ បាត់។ បើទំព័រនេះគ្មានជម្រើសនេះទេ សូមបើកទំព័រឡើងវិញ។')
}

/** Invisible characters (Khmer typing leaves zero-width spaces) are not a note. */
export const isBlank = (text: string): boolean => text.replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, '') === ''

/** A new received date carries a cost, so it belongs to a person who may add stock with cost. */
export function mayAddReceivedDate(user: PermissionUser): boolean {
  return getActionTier(user, 'inventory', 'adjust') === 'full' && canEditAcquisitionCosts(user)
}

const asksReason = (correction: StockCorrection): boolean => correction.after < correction.before && correction.fixedKind === undefined

/** The rule itself. `reasons`: the shop's list, read by askStockCorrection for a change that asks one. */
export function checkStockCorrection(user: PermissionUser, correction: StockCorrection, reasons: readonly InventoryReason[] = []): StockCorrectionAnswer {
  const lowers = correction.after < correction.before
  const raises = correction.after > correction.before
  const note = typeof correction.reason === 'string' ? correction.reason.trim() : ''
  if (!lowers && !raises && !correction.movesBetweenDates) return { ok: true, removalKind: null, text: note }

  let removalKind: RemovalKind | null = lowers ? correction.fixedKind ?? null : correction.movesBetweenDates ? 'count' : null
  let text = note
  if (asksReason(correction)) {
    const named = correction.stock_reason !== undefined
    const chosen = named ? reasonNamed(reasons, correction.stock_reason) : reasonOfText(reasons, note)
    if (!chosen) return refuse(400, 'stock_reason_required', 'Choose a reason from the list. If this page has no such choice, reload it. ជ្រើសរើសមូលហេតុពីបញ្ជី។ បើទំព័រនេះគ្មានជម្រើសនេះទេ សូមបើកទំព័រឡើងវិញ។')
    if (correction.mustBeLoss && chosen.counts_as === 'none') return refuse(400, 'stock_line_not_a_loss', 'This stock is gone. Choose a reason for broken or lost goods. ស្តុកនេះនឹងបាត់ពីបញ្ជី។ ជ្រើសរើសមូលហេតុសម្រាប់ទំនិញខូច ឬបាត់។')
    removalKind = chosen.counts_as === 'none' ? 'count' : chosen.counts_as ?? null
    if (named && !correction.textAsSent) text = `${chosen.label}: ${note}`
  }
  if (isBlank(note)) return refuse(400, 'stock_note_required', 'Write a note. If this page has no place for it, reload it. សរសេរកំណត់ចំណាំ។ បើទំព័រនេះគ្មានកន្លែងសរសេរទេ សូមបើកទំព័រឡើងវិញ។')
  // The limit is for what the person writes; the label in front of it is ours.
  if (stockReasonTooLong(note)) return refuse(400, 'reason_too_long', `Reason is too long (max ${STOCK_REASON_MAX_LENGTH} characters)`)
  if (raises) {
    if (correction.receivedDate !== 'existing' && correction.receivedDate !== 'new') {
      return refuse(400, 'stock_date_required', 'Choose the received date. If this page has no such choice, reload it. ជ្រើសរើសថ្ងៃចូល។ បើទំព័រនេះគ្មានជម្រើសនេះទេ សូមបើកទំព័រឡើងវិញ។')
    }
    if (correction.receivedDate === 'new' && !mayAddReceivedDate(user)) {
      return refuse(403, 'stock_new_date_not_allowed', 'Only a person who may add stock with cost can add a new received date. មានតែអ្នកដែលអាចបញ្ចូលស្តុកជាមួយថ្លៃដើមប៉ុណ្ណោះ ទើបអាចបន្ថែមថ្ងៃចូលថ្មីបាន។')
    }
  }
  return { ok: true, removalKind, text }
}

/** checkStockCorrection with the shop's list, which is read only for a change that asks a reason. */
export async function askStockCorrection(db: Parameters<typeof readReasons>[0], user: PermissionUser, correction: StockCorrection): Promise<StockCorrectionAnswer> {
  return checkStockCorrection(user, correction, asksReason(correction) ? await readReasons(db) : [])
}

/** Stock a merge writes off: a reason and a Note. `held` is what the merged product still holds; nothing held asks nothing. */
export async function checkMergeWriteOff(db: Parameters<typeof readReasons>[0], user: PermissionUser, held: number, body: { stock_reason?: unknown; reason?: unknown }):
  Promise<{ refusal: StockCorrectionRefusal; removal?: undefined } | { refusal?: undefined; removal?: { kind: LossKind | null; note: string } }> {
  if (!(held > 0)) return {}
  const rule = await askStockCorrection(db, user, { before: held, after: 0, mustBeLoss: true, stock_reason: body.stock_reason, reason: body.reason })
  return rule.ok ? { removal: { kind: rule.removalKind as LossKind | null, note: rule.text } } : { refusal: rule }
}
