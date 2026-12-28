import { canEditAcquisitionCosts } from './acquisitionCostAccess'
import { getActionTier, type PermissionUser } from './permissions'
import { LOSS_KINDS, REMOVAL_KINDS, type LossKind, type RemovalKind } from './removalLosses'
import { STOCK_REASON_MAX_LENGTH, stockReasonTooLong } from './stockReason'

/**
 * The one rule for a person who corrects a stock figure (owner, A258 and A263, 27 Dec 2026). Every writer that lowers stock or sets a figure asks it before its first write.
 *   Lower:  Operation (count, broken or lost) and a Note. Nothing is chosen or written for the person.
 *   Higher: a Note and the received date, an existing one, or a new one from a person who may add stock with cost.
 * Sales, transfers, returns, receipts, undo, redo and revert are not corrections and do not ask it; undo and redo carry the kind their row has.
 * The page sends the Operation as `removal_kind` and the Note as `reason`.
 */
export type StockCorrection = {
  /** The figure the person sees and the figure they want: the branch total, or one received date where only that one is changed. */
  before: number
  after: number
  removal_kind?: unknown
  reason?: unknown
  /** The kinds this screen offers, when it is not all of them (a merge that removes stock offers no count). */
  offers?: readonly RemovalKind[]
  /** The screen's own kind, where the person is not asked: 'broken' for disposing damaged stock, 'count' for a dated count, null for units set aside as damaged. */
  fixedKind?: RemovalKind | null
  /** Units move between received dates: a lowered date is then a count, unless the total goes down. */
  movesBetweenDates?: boolean
  /** For a higher figure: the received date the units go to. */
  receivedDate?: 'existing' | 'new' | null
}

export type StockCorrectionRefusal = { ok: false; status: 400 | 403; body: { error: string; code: string } }
/** `removalKind` is what every lowered row stores; a raised row stores none. */
export type StockCorrectionAnswer = { ok: true; removalKind: RemovalKind | null; note: string } | StockCorrectionRefusal

const KIND_WORDS: Record<RemovalKind, { en: string; km: string }> = {
  count: { en: 'Count', km: 'រាប់' },
  broken: { en: 'Broken', km: 'ខូច' },
  lost: { en: 'Lost', km: 'បាត់' },
}

const eitherOf = (words: string[], or: string): string =>
  words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} ${or} ${words[words.length - 1]}`

const refuse = (status: 400 | 403, code: string, error: string): StockCorrectionRefusal => ({ ok: false, status, body: { error, code } })

/** The Operation a person chose, or the refusal that names the choices. */
export function chosenKind(value: unknown, offers: readonly RemovalKind[] = REMOVAL_KINDS): RemovalKind | StockCorrectionRefusal {
  return offers.find((offered) => offered === value)
    ?? refuse(400, 'stock_kind_required', `Choose ${eitherOf(offers.map((offered) => KIND_WORDS[offered].en), 'or')}. If this page has no such choice, reload it. `
      + `ជ្រើសរើស ${eitherOf(offers.map((offered) => KIND_WORDS[offered].km), 'ឬ')}។ បើទំព័រនេះគ្មានជម្រើសនេះទេ សូមបើកទំព័រឡើងវិញ។`)
}

/** Invisible characters (Khmer typing leaves zero-width spaces) are not a note. */
const isBlank = (text: string): boolean => text.replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, '') === ''

/** A new received date carries a cost, so it belongs to a person who may add stock with cost. */
export function mayAddReceivedDate(user: PermissionUser): boolean {
  return getActionTier(user, 'inventory', 'adjust') === 'full' && canEditAcquisitionCosts(user)
}

export function checkStockCorrection(user: PermissionUser, correction: StockCorrection): StockCorrectionAnswer {
  const lowers = correction.after < correction.before
  const raises = correction.after > correction.before
  const note = typeof correction.reason === 'string' ? correction.reason.trim() : ''
  if (!lowers && !raises && !correction.movesBetweenDates) return { ok: true, removalKind: null, note }

  let removalKind: RemovalKind | null = correction.movesBetweenDates ? 'count' : null
  if (lowers) {
    const kind = correction.fixedKind === undefined ? chosenKind(correction.removal_kind, correction.offers) : correction.fixedKind
    if (kind && typeof kind === 'object') return kind
    removalKind = kind
  }
  if (isBlank(note)) return refuse(400, 'stock_note_required', 'Write a note. If this page has no place for it, reload it. សរសេរកំណត់ចំណាំ។ បើទំព័រនេះគ្មានកន្លែងសរសេរទេ សូមបើកទំព័រឡើងវិញ។')
  if (stockReasonTooLong(note)) return refuse(400, 'reason_too_long', `Reason is too long (max ${STOCK_REASON_MAX_LENGTH} characters)`)
  if (raises) {
    if (correction.receivedDate !== 'existing' && correction.receivedDate !== 'new') {
      return refuse(400, 'stock_date_required', 'Choose the received date. If this page has no such choice, reload it. ជ្រើសរើសថ្ងៃចូល។ បើទំព័រនេះគ្មានជម្រើសនេះទេ សូមបើកទំព័រឡើងវិញ។')
    }
    if (correction.receivedDate === 'new' && !mayAddReceivedDate(user)) {
      return refuse(403, 'stock_new_date_not_allowed', 'Only a person who may add stock with cost can add a new received date. មានតែអ្នកដែលអាចបញ្ចូលស្តុកជាមួយថ្លៃដើមប៉ុណ្ណោះ ទើបអាចបន្ថែមថ្ងៃចូលថ្មីបាន។')
    }
  }
  return { ok: true, removalKind, note }
}

/** Stock a merge writes off is a loss the person names: Broken or Lost, and a Note. `held` is what the merged product still holds; nothing held asks nothing. */
export function checkMergeWriteOff(user: PermissionUser, held: number, body: { removal_kind?: unknown; reason?: unknown }):
  { refusal: StockCorrectionRefusal; removal?: undefined } | { refusal?: undefined; removal?: { kind: LossKind; note: string } } {
  const rule = checkStockCorrection(user, { before: held, after: 0, offers: LOSS_KINDS, removal_kind: body.removal_kind, reason: body.reason })
  if (!rule.ok) return { refusal: rule }
  return rule.removalKind ? { removal: { kind: rule.removalKind as LossKind, note: rule.note } } : {}
}
