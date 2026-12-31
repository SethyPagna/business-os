export type WriteErrorDetail = {
  channel?: unknown
  code?: unknown
  outcome?: unknown
  reason?: unknown
  timeoutMs?: unknown
}

export type WriteErrorTranslator = (key: string) => string | undefined

export type WriteErrorPresentation = {
  title: string
  detail: string
  unknownOutcome: boolean
  /** The one line the global bar draws without a tap: an unknown save must say to check before saving again. */
  barText: string
  /** The app build is too old to save: the bar offers Restart now itself. */
  restart?: boolean
}

type RejectionDetail = readonly [key: string, fallback: string]

const GENERIC_REJECTION_DETAIL: RejectionDetail = ['write_rejected_details', 'Not saved. Check the details, then try again.']

// Keyed by the Worker's refusal code (cloudflare/src/routes/settings.ts).
const REJECTION_DETAILS: ReadonlyMap<string, RejectionDetail> = new Map<string, RejectionDetail>([
  ['date_in_future', ['date_entry_after_today', 'This date cannot be after today.']],
  ['invalid_discount_limit', ['invalid_discount_limit', 'Enter a discount from 0 to 100 percent.']],
  ['invalid_portal_language', ['write_rejected_portal_language', 'The website language must be English or Khmer.']],
  ['portal_translation_private_key', ['write_rejected_portal_translation_key', 'A translation entry name cannot be published. Rename it, then save again.']],
])

// Refusals the screen that sent the write already explains in the user's language (owner R40: cash needs an open shift, shown by the POS, the
// Sales form and the Returns toast; a stale tab's 409 close_previous_shift_first from POST /api/shifts/open, shown by ShiftGate's must-close modal or
// CashShiftNote's message). The global bar's generic text would only repeat them, so it stays away for these codes.
const SCREEN_PRESENTED_REFUSALS: ReadonlySet<string> = new Set(['shift_required_for_cash', 'close_previous_shift_first'])

// The refusals that free the order at the till and that its own toast restates in the user's language (api/saleSubmitErrors.ts; pinned complete by
// tests/writeBannerOwnRefusal.test.ts). Only the POS sale create ('sales:create') shows them; the Sales edit, add-items, status and bulk writes
// can answer the same codes without restating them, so they keep the bar.
const POS_SALE_CREATE_CHANNEL = 'sales:create'
const POS_SALE_CREATE_REFUSALS: ReadonlySet<string> = new Set(['delivery_contact_missing', 'customer_state_conflict', 'insufficient_payment_for_status', 'sale_payment_rows_mismatch', 'riel_cash_not_hundreds', 'sale_discount_exceeds_price', 'sale_discount_exceeds_subtotal', 'insufficient_stock_for_item', 'membership_discount_without_points', 'membership_points_not_whole_units', 'membership_discount_above_points_value', 'stock_conflict', 'invalid_actual_change_total', 'discount_ok_required', 'discount_ok_waiting'])

export function writeRefusalHasOwnMessage(error: WriteErrorDetail | null | undefined): boolean {
  if (typeof error?.code !== 'string') return false
  return SCREEN_PRESENTED_REFUSALS.has(error.code) || (error.channel === POS_SALE_CREATE_CHANNEL && POS_SALE_CREATE_REFUSALS.has(error.code))
}

function copy(t: WriteErrorTranslator, key: string, fallback: string): string {
  const translated = t(key)
  return translated && translated !== key ? translated : fallback
}

function timeoutSeconds(timeoutMs: unknown): number | null {
  const parsed = Number(timeoutMs)
  if (!Number.isFinite(parsed) || parsed <= 0) return null
  return Math.max(1, Math.round(parsed / 1000))
}

/**
 * Presents only stable, machine-readable write outcomes to the operator.
 * Server prose remains available in technical diagnostics, but it is not safe
 * to put untranslated or implementation-specific text in the global banner.
 */
export function presentWriteError(error: WriteErrorDetail, t: WriteErrorTranslator): WriteErrorPresentation {
  const code = String(error.code || '')
  const outcome = String(error.outcome || '')
  const unknownOutcome = outcome === 'unknown' || code === 'request_timeout' || code === 'write_outcome_unknown'

  if (unknownOutcome) {
    const seconds = timeoutSeconds(error.timeoutMs)
    const fallback = seconds === null
      ? 'Check the record before retrying.'
      : `Timed out (${seconds}s). Check the record.`
    return {
      title: copy(t, 'write_outcome_unknown_title', 'Result unknown'),
      detail: copy(t, seconds === null ? 'write_outcome_unknown' : 'write_outcome_unknown_timeout', fallback).replace('{seconds}', String(seconds ?? '')),
      unknownOutcome: true,
      barText: copy(t, 'write_outcome_unknown_bar', 'Result unknown. Check the record first.'),
    }
  }

  // N13: the Worker refuses a write that omits its request identity, or an expense /
  // promotion edit that omits the version it read (expected_updated_at). Both can only
  // come from an app build that predates the requirement, so both mean "reload the app".
  if (code === 'client_request_id_required' || code === 'expected_updated_at_required') {
    const title = copy(t, 'write_failed_title', 'Not saved')
    return {
      title,
      detail: copy(t, 'write_failed_app_out_of_date', 'Old app. Not saved. Tap Restart now.'),
      unknownOutcome: false,
      barText: copy(t, 'write_failed_app_out_of_date_bar', 'Old app. Not saved.'),
      restart: true,
    }
  }

  if (String(error.reason || '').startsWith('server_')) {
    const title = copy(t, 'write_blocked_title', 'Not sent')
    return {
      title,
      detail: copy(t, 'write_server_unavailable', 'Server unreachable. Retry when back.'),
      unknownOutcome: false,
      barText: title,
    }
  }

  const [detailKey, detailFallback] = REJECTION_DETAILS.get(code) ?? GENERIC_REJECTION_DETAIL
  const title = copy(t, 'write_rejected_title', 'Change refused')
  return {
    title,
    detail: copy(t, detailKey, detailFallback),
    unknownOutcome: false,
    barText: title,
  }
}
