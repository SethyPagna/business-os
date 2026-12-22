import { apiFetch, cacheInvalidate, route } from './http.ts'
import { parseServerTimestampMs } from '../utils/formatters.ts'
import { dispatchResolvedSyncError, type SyncProblemReference } from '../utils/syncProblemLifecycle.ts'
import { adoptLegacyRetryRecord, assertRetryRecordAccount, retryRecordKey } from './retryRecordScope.ts'

const unresolvedShiftWrites = new Map<string, SyncProblemReference>()
async function shiftWrite<T>(channel: string, send: () => Promise<T>, local: null, isWrite: true, actorId?: number | string): Promise<T | null> {
  const warningKey = `${actorId}:${channel}`
  const previous = unresolvedShiftWrites.get(warningKey)
  const resolvePrevious = () => {
    dispatchResolvedSyncError(previous)
    if (unresolvedShiftWrites.get(warningKey) === previous) unresolvedShiftWrites.delete(warningKey)
  }
  try {
    const result = await route<T>(channel, send, local, isWrite)
    resolvePrevious()
    return result
  } catch (cause) {
    const error = cause as { syncErrorId?: string; syncErrorChannel?: string; code?: string; outcome?: string }
    if (error.outcome === 'rejected') resolvePrevious()
    if (error.outcome === 'unknown' && error.syncErrorId) unresolvedShiftWrites.set(warningKey, { errorId: error.syncErrorId, channel: error.syncErrorChannel, code: error.code })
    throw cause
  }
}

type ShiftMutationBody = Record<string, unknown>

// The pending-request store. Site data can be blocked outright (iOS Safari's
// "Block All Cookies"), where even TOUCHING window.sessionStorage throws
// SecurityError -- so a shift edit on such a device died with an opaque
// browser error before it ever reached the network. Reads degrade to "no
// pending request"; the write REPORTS whether the value read back, because
// shiftMutationFetch below refuses to dispatch a shift mutation it could not
// make recoverable.
function shiftRequestStore(): Storage | null {
  try {
    return window.sessionStorage || null
  } catch {
    return null
  }
}

function readShiftRequest(key: string): string | null {
  try {
    return shiftRequestStore()?.getItem(key) ?? null
  } catch {
    return null
  }
}

function writeShiftRequest(key: string, value: string): boolean {
  try {
    const store = shiftRequestStore()
    if (!store) return false
    store.setItem(key, value)
    return store.getItem(key) === value
  } catch {
    return false
  }
}

function clearShiftRequest(key: string, expected: string): void {
  try {
    const store = shiftRequestStore()
    if (store && store.getItem(key) === expected) store.removeItem(key)
  } catch {
    // Nothing to clear if the store was never usable.
  }
}

const SHIFT_REQUEST_PREFIX = 'businessos_shift_request_v1:'
function shiftRequestKey(actorId: number | string, method: string, path: string): string {
  const key = retryRecordKey(SHIFT_REQUEST_PREFIX, actorId, method, path)
  adoptLegacyRetryRecord(shiftRequestStore(), `${SHIFT_REQUEST_PREFIX}${actorId}:${method}:${path}`, key)
  return key
}

export function freezeShiftMutation(body: ShiftMutationBody): ShiftMutationBody {
  return JSON.parse(JSON.stringify({ ...body, client_request_id: body.client_request_id || crypto.randomUUID() }))
}

export function pendingShiftMutation(actorId: number | string | undefined, id: number) {
  if (!actorId || typeof window === 'undefined') return null
  for (const action of ['edit', 'close', 'reopen', 'cancel'] as const) {
    const method = action === 'edit' ? 'PATCH' : 'POST'
    const path = `/api/shifts/${id}${action === 'edit' ? '' : `/${action}`}`
    const raw = readShiftRequest(shiftRequestKey(actorId, method, path))
    if (raw) return { action, body: JSON.parse(raw) as ShiftMutationBody }
  }
  return null
}

/** Saved before I/O, scoped to the signed-in actor and exact endpoint. A new
 * draft cannot replace a request whose acknowledgement has been lost. */
async function shiftMutationFetch(method: string, path: string, body: ShiftMutationBody, actorId?: number | string) {
  if (!actorId) throw new Error('The signed-in shift operator is required')
  assertRetryRecordAccount()
  const key = shiftRequestKey(actorId, method, path)
  const prior = readShiftRequest(key)
  const frozen = prior ? JSON.parse(prior) as ShiftMutationBody : freezeShiftMutation(body)
  const serialized = JSON.stringify(frozen)
  // Unchanged fail-closed contract: no dispatch unless the exact request is
  // provably recoverable. writeShiftRequest performs the same read-back check
  // that used to live on the next line, so blocked storage now raises this
  // readable error instead of a raw SecurityError from the property access.
  if (!writeShiftRequest(key, serialized)) throw new Error('Could not save the shift retry request')
  const clearExactPending = () => clearShiftRequest(key, serialized)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await apiFetch(method, path, frozen, 45_000, { skipWriteDedupe: true })
      const targetId = Number(path.match(/\/shifts\/(\d+)/)?.[1])
      const exactTarget = path.endsWith('/reopen')
        ? result?.reopened_from_shift_id === targetId && result?.shift?.parent_shift_id === targetId
        : result?.shift?.id === targetId
          || (path.endsWith('/close') && result?.replayed === true && result?.status === 'closed' && Number(result?.id) === targetId)
      if (!exactTarget) throw Object.assign(new Error('Could not verify the committed shift'), { outcome: 'unknown' })
      clearExactPending()
      return result
    } catch (cause) {
      const error = cause as Error & { status?: number; outcome?: string; code?: string }
      const status = Number(error.status)
      // A previous timeout cannot turn a readable, final rejection into an
      // unknown result forever. Edge interference already carries unknown;
      // timeout/throttling responses keep the exact request for a later retry.
      const rejected = error.code === 'shift_request_superseded'
        || (status >= 400 && status < 500 && status !== 408 && status !== 429 && error.outcome !== 'unknown')
      if (rejected) {
        clearExactPending()
        error.outcome = 'rejected'
        throw error
      }
      const unknown = error.outcome === 'unknown' || !status || status >= 500 || status === 408 || status === 429
      if (unknown && attempt === 0) continue // exact receipt replay reconciles a lost response
      if (unknown) error.outcome = 'unknown'
      throw error
    }
  }
}

export function shiftTimestampIsFuture(value: string, now = Date.now()): boolean {
  return new Date(value).getTime() > now
}

// Cash-drawer shift registration (see cloudflare/src/routes/shifts.ts +
// migration 0116).
//
// NO LOCAL FALLBACK AND NO OFFLINE MIRROR, on purpose. Every other transport
// here passes a localFn to route() so a read still answers offline; this one
// passes null. A shift float is a count of physical cash in one drawer at one
// moment, and a queued offline "registration" would let two devices each open
// the same morning and reconcile into exactly the duplicate the server's
// UNIQUE index exists to prevent. Offline, the read fails, the prompt stays
// up, and nothing is written -- which is the correct behaviour anyway, since
// the employee has not registered yet.

/**
 * The drawer reconciliation the server computes in ONE place
 * (cloudflare/src/lib/shiftReconciliation.ts) and returns with the close and
 * with the shift reads. Per currency, never cross-converted:
 *
 *   expected   = opening + additional change used + cash sales - refunds - expenses - courier
 *   difference = counted - expected
 *
 * The client renders these numbers and NEVER recomputes them. A second
 * implementation on this side is exactly how the app, the close dialog and
 * the Telegram shift report would come to disagree about one drawer -- which
 * is why the old `shiftCashDifference` helper (counted minus the opening
 * float) is gone rather than repointed: on a drawer that took $40 of cash
 * sales it reported a $3.25 SURPLUS for a till that is $28 short.
 */
export type ShiftMoney = { usd: number; khr: number }
export type ShiftCountedMoney = { usd: number | null; khr: number | null }
export type ShiftReconciliation = {
  opening: ShiftCountedMoney
  additional_cash?: ShiftMoney
  cash_sales: ShiftMoney
  refunds: ShiftMoney
  expenses: ShiftMoney
  courier: ShiftMoney
  expected: ShiftCountedMoney
  counted: ShiftCountedMoney
  difference: ShiftCountedMoney
  /** A component could not be established; the figures are shown with a warning. */
  needs_review: boolean
  /** Machine codes, translated by the app's own pack. */
  review_codes: string[]
}

/** Mirrors cloudflare/src/lib/shiftReconciliation.ts ShiftCloseDrift. */
export type ShiftCloseDrift = {
  components: Array<{ key: string; stored: ShiftCountedMoney; current: ShiftCountedMoney }>
  sales: Array<{
    sale_id: number
    change: 'added' | 'removed' | 'changed'
    /** [cash USD, cash KHR, other USD, other KHR] at the close / now; null when absent. */
    before: [number, number, number, number] | null
    after: [number, number, number, number] | null
    receipt_number?: string | null
    created_at?: string | null
    sale_status?: string | null
  }>
  sales_total: number
  sales_unavailable: boolean
  current: ShiftReconciliation
}

export type Shift = {
  id: number
  shift_code: string
  scope_mode: ShiftScopeMode
  user_id: number
  user_name: string | null
  branch_id: number | null
  branch_name: string | null
  business_date: string
  opened_at: string
  opening_float_usd: number | null
  opening_float_khr: number | null
  additional_cash_usd?: number
  additional_cash_khr?: number
  opening_note: string | null
  closed_at: string | null
  closing_counted_usd: number | null
  closing_counted_khr: number | null
  closing_note: string | null
  /** GET /current only: this open earlier-day shift can be closed late (a reason and a day-bounded time). */
  late_close?: boolean
  /** GET /current only: the caller opened this earlier-day shift, so it must close it before it can sell (owner A96/A97). */
  must_close?: boolean
  closed_by_user_id: number | null
  closed_by_user_name: string | null
  revision: number
  capabilities: ShiftCapabilities
  cancelled_at: string | null
  cancelled_by_user_id: number | null
  cancelled_by_user_name: string | null
  cancel_reason: string | null
  parent_shift_id: number | null
  /**
   * The instant a close of THIS row must not pass -- the opening of the
   * segment that follows it, as the Worker's OWN interval guard computes it
   * (routes/shifts.ts closeBoundFor, the helper intervalError itself calls).
   * A closing time later than this is answered 409 "Closing time overlaps the
   * next shift segment."
   *
   * Null when nothing follows the row, in which case only the clock bounds
   * the close; absent means the server did not say (a row from an older
   * Worker, or a cached response), never "none". Carried by every read and
   * write response that offers a close, so the form that seeds from it cannot
   * be handed a row that lost it.
   */
  close_before?: string | null
  reopen_reason: string | null
  reopened_by_user_id: number | null
  reopened_by_user_name: string | null
  /**
   * How many CORRECTIONS this shift record carries -- the Edited badge on the
   * row. Counted by the server over the whole lineage and excluding the close,
   * cancel and reopen transitions (routes/shifts.ts, AMENDMENT_COUNT_SQL), so
   * a closed shift that was never corrected reads 0.
   *
   * Optional: a response cached by an older build does not carry it, and an
   * absent value must read as "the server did not say", never as "edited".
   */
  amendment_count?: number
  /**
   * False when the branch this shift was opened on no longer trades (N7: Shop
   * after the cutover). The record stays readable, labelled with the
   * `branch_name` stored at open; the server withholds edit and reopen, and a
   * drawer still open there can only be closed or cancelled. Absent means the
   * server did not say (an older Worker) and reads as active.
   */
  branch_active?: boolean
  // Present on the close response and on the shift reads. Absent on rows that
  // come back from a list (the server does not price a whole page of shifts).
  reconciliation?: ShiftReconciliation | null
  /**
   * N4: where `reconciliation` came from. 'stored' = the figures written at
   * the close (migration 0237) -- a closed shift's drawer never moves after
   * it closes. 'computed' = recomputed now: every open shift, and a shift
   * closed before figures were stored. Absent/null = the server did not say.
   */
  reconciliation_source?: 'stored' | 'computed' | null
  close_figures_taken_at?: string | null
  /** What moved after the close, beside -- never instead of -- the stored figures. */
  close_drift?: ShiftCloseDrift | null
  // The admin report half. Null for a caller without the shift-review
  // capability, and absent from list rows and from /current -- see
  // `ShiftFigures`.
  figures?: ShiftFigures | null
}

/**
 * The shift REPORT figures, computed once on the server
 * (cloudflare/src/lib/shiftReconciliation.ts) and rendered here as they
 * arrive. Two halves that never mix:
 *
 *   * `opening` / `closing` are the REGISTRATION -- the cash counted into the
 *     drawer at open and out of it at end, per currency. A record for the
 *     report and nothing else: no sales, cost or profit figure is derived
 *     from them, which is why the same window prices identically whatever
 *     was counted (owner ruling, Sep 6 2026).
 *   * everything else is the business, from the sales kernel and the `fees`
 *     table. `credit_usd` is what Not Paid sales still OWE (owner, 21 Oct
 *     2026), printed as a positive note and subtracted from nothing.
 *     `sales_without_not_paid_usd` / `profit_without_not_paid_usd` are the
 *     same figures without Not Paid sales (owner, 20 Oct 2026).
 *
 * `delivery_cost` counts both ways a courier gets paid (a fee row typed
 * delivery, and a payout recorded on the sale) and `other_expenses` is every
 * remaining fee, so the two always sum to the drawer's expense outflow.
 */
export type ShiftFigures = {
  opening: ShiftCountedMoney
  additional_cash?: ShiftMoney
  closing: ShiftCountedMoney
  sales_usd: number
  /** Cost, profit and removal loss are ABSENT for a reader without View product costs (the Worker's gateShiftFiguresCosts). */
  cogs_usd?: number
  profit_usd?: number
  sales_without_not_paid_usd?: number
  profit_without_not_paid_usd?: number
  delivery_fee_usd: number
  credit_usd: number
  refunds_usd: number
  delivery_cost: ShiftMoney
  other_expenses: ShiftMoney
}

export type ShiftCapabilities = {
  can_edit: boolean
  can_close: boolean
  can_reopen: boolean
  can_cancel: boolean
}

export type ShiftScopeMode = 'per_account' | 'shop_wide'

export type ShiftPolicy = {
  scope_mode: ShiftScopeMode
  admin_exempt: boolean
}

export type ShiftState = {
  shift: Shift | null
  policy: ShiftPolicy
  exempt: boolean
  // True only when today has no shift row at all. This is the prompt
  // condition, and it stays true across reloads, new tabs and other devices
  // until the float is actually registered -- the owner's "will prompt until
  // it is registered".
  needs_registration: boolean
  is_open: boolean
  can_end: boolean
  already_registered?: boolean
  already_closed?: boolean
  /** Most recent shift still OPEN from a PREVIOUS business day, same account/branch.
   *  Answered only by GET /current: `undefined` means the server did not say
   *  (older Worker, or a write response), never "none". */
  previous_open_shift?: Shift | null
  /**
   * The opening of the segment that follows `previous_open_shift`, as the
   * Worker's OWN interval guard computes it -- the instant a close of that row
   * must not pass, or `POST /:id/close` answers 409 "Closing time overlaps the
   * next shift segment."
   *
   * Not today's opening. With two or more stale days still open, the segment
   * after the offered row is the NEXT STALE DAY, and seeding the form against
   * today's shift refused every drain but the last. Null when nothing follows
   * the offered row (today is not registered yet), in which case only the
   * clock bounds the close. `undefined` is "the server did not say".
   */
  previous_open_close_before?: string | null
  /**
   * N7: the till asked about a branch that no longer trades (Shop after the
   * cutover). GET /current answers 200 instead of refusing: `shift` is the
   * caller's own drawer still open there (so End Shift can close it), nothing
   * can be registered, and this names the active branch that took over, when
   * there is one. Null on an active branch; absent from an older Worker.
   */
  code?: string
  branch_inactive?: ShiftBranchInactive | null
}

export type ShiftBranchInactive = {
  branch_id: number
  branch_name: string
  successor_branch_id: number | null
  successor_branch_name: string | null
}

export type ShiftAmendment = {
  id: number
  shift_session_id: number
  actor_user_id: number
  actor_name: string | null
  reason: string
  before_json: string
  after_json: string
  created_at: string
}

export type ShiftListResult = { shifts: Shift[]; scope: 'all' | 'own'; page?: number; page_size?: number; total?: number; has_more?: boolean }
/**
 * One shift RECORD: the segment that was asked for, every segment of its
 * lineage oldest first (a reopen continues a shift into a new row), and the
 * before/after records of all of them on one timeline -- each naming its own
 * `shift_session_id`. `segments` is optional so a response from an older
 * Worker still renders as the single segment it describes.
 */
export type ShiftHistoryResult = { shift: Shift; segments?: Shift[]; amendments: ShiftAmendment[] }

export function orderShiftRows(rows: Shift[]): Shift[] {
  return [...rows].sort((left, right) => {
    const leftOpen = left.closed_at == null && left.cancelled_at == null
    const rightOpen = right.closed_at == null && right.cancelled_at == null
    const openOrder = Number(!leftOpen) - Number(!rightOpen)
    if (openOrder !== 0) return openOrder
    const dateOrder = right.business_date.localeCompare(left.business_date)
    if (dateOrder !== 0) return dateOrder
    const openedOrder = right.opened_at.localeCompare(left.opened_at)
    return openedOrder || right.id - left.id
  })
}

export function parseShiftCount(value: unknown): number | null {
  if ((typeof value !== 'string' && typeof value !== 'number') || (typeof value === 'string' && value.trim() === '')) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

export type ShiftCountBlocker = 'both_blank' | 'invalid'

/**
 * Why a two-currency count pair cannot be submitted yet, or null when it can.
 * Rendered NEXT TO the button (ShiftSubmitRow), never swallowed by a bare
 * `disabled`. The action is allowed once EITHER field holds a valid count.
 *
 * `blankMeansUncounted` is the report-only registration rule. A blank field is
 * unknown/null; an explicit 0 is a measured zero. Opening, reopening and close
 * all use this option, while an invalid non-blank entry still blocks.
 * An invalid entry (negative, NaN) still blocks everywhere.
 */
export function shiftCountPairBlocker(
  usd: unknown,
  khr: unknown,
  options: { blankMeansUncounted?: boolean } = {},
): ShiftCountBlocker | null {
  const usdBlank = typeof usd === 'string' && usd.trim() === ''
  const khrBlank = typeof khr === 'string' && khr.trim() === ''
  if (usdBlank && khrBlank) return options.blankMeansUncounted ? null : 'both_blank'
  if ((!usdBlank && parseShiftCount(usd) == null) || (!khrBlank && parseShiftCount(khr) == null)) return 'invalid'
  if (!options.blankMeansUncounted && (usdBlank || khrBlank)) return 'invalid'
  return null
}

/**
 * The counted drawer a CLOSE form submits.
 *
 * Each currency is independent. A blank field means that currency was not
 * counted, which is null on the wire and NULL in the column -- never 0,
 * because "the till held nothing" and "nobody counted the till" are different
 * facts and the shift report prints them differently. An explicit 0 remains a
 * measured zero. ONE implementation is used by POS close and by the Shifts
 * popup's close.
 */
export function shiftClosingCounts(usd: unknown, khr: unknown): { usd: number | null; khr: number | null } {
  return { usd: parseShiftCount(usd), khr: parseShiftCount(khr) }
}

/** Opening registration uses the same per-currency blank/null contract. */
export const shiftOpeningCounts = shiftClosingCounts

function requiredShiftCount(value: unknown, label: string): number {
  const parsed = parseShiftCount(value)
  if (parsed == null) throw new Error(`${label} must be an explicit non-negative number`)
  return parsed
}

/** A count that may legitimately be absent (the closing drawer). */
function optionalShiftCount(value: unknown, label: string): number | null {
  if (value == null) return null
  return requiredShiftCount(value, label)
}

// Shift timestamps are entered in the shop's canonical Phnom Penh wall clock.
// Cambodia is UTC+07 year-round, so attaching the offset prevents a cashier's
// device timezone from silently moving a historical close by an hour or a day.
/** The Phnom Penh wall clock of an instant as the 'YYYY-MM-DDTHH:mm' text
 *  DateTimeEntryInput stores and shiftLocalDateTimeToIso reads back: that
 *  parser's own round-trip identity, inverted (Cambodia is UTC+07 year-round). */
export function shiftLocalDateTimeFromMs(ms: number): string {
  return new Date(ms + 7 * 60 * 60 * 1000).toISOString().slice(0, 16)
}

/**
 * The closing moment a close form OPENS with, between the two bounds the
 * Worker actually enforces on `POST /shifts/:id/close`. ONE definition for
 * both forms that offer a close -- the POS carry-over step and the Shifts
 * popup -- because when there were two they immediately disagreed and one of
 * them seeded a moment the Worker always refused.
 *
 * UPPER -- `closeBefore`: the opening of the segment that FOLLOWS this row
 * (`close_before` on the row, `previous_open_close_before` beside the POS
 * carry-over). `intervalError` in cloudflare/src/routes/shifts.ts answers 409
 * "Closing time overlaps the next shift segment." for anything past it. It is
 * NOT today's opening: with two or more stale days still open, the next
 * segment is the next STALE day, and a form seeded against today's shift was
 * refused on every drain but the last. One minute before the bound is the
 * latest moment the server accepts; `now` is used only when nothing follows
 * this row at all.
 *
 * LOWER -- the row's OWN opening. `closedAtMs < opened_at` is a 400 ("Closing
 * time cannot be before opening time."), and a row opened in the last minute
 * before midnight with the next segment seconds later made the upper bound
 * land before it. The clamp rounds that opening UP to a whole minute, because
 * the field itself holds minutes (shiftLocalDateTimeFromMs slices to `:mm`)
 * and a 23:59:30 opening floored to 23:59 is still before itself.
 *
 * Both bounds inside one minute of each other is the one case no minute-
 * resolution value satisfies; the Worker's own sentence names it.
 */
export function carryOverCloseSeedMs(closeBefore: string | null | undefined, ownOpenedAt: string | null | undefined, nowMs: number): number {
  const boundMs = parseServerTimestampMs(closeBefore)
  const seedMs = Number.isFinite(boundMs) ? Math.min(nowMs, boundMs - 60_000) : nowMs
  const ownMs = parseServerTimestampMs(ownOpenedAt)
  return Number.isFinite(ownMs) ? Math.max(seedMs, Math.ceil(ownMs / 60_000) * 60_000) : seedMs
}

export function shiftLocalDateTimeToIso(value: string): string {
  const normalized = value.trim()
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(normalized)) throw new Error('A shift date and time is required')
  const parsed = new Date(`${normalized}:00+07:00`)
  if (Number.isNaN(parsed.getTime())) throw new Error('Invalid shift date and time')
  if (new Date(parsed.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 16) !== normalized) throw new Error('Invalid shift date and time')
  return parsed.toISOString()
}

function queryString(values: Record<string, string | number | null | undefined>): string {
  const query = new URLSearchParams()
  Object.entries(values).forEach(([key, value]) => {
    if (value != null && String(value).trim() !== '') query.set(key, String(value))
  })
  const encoded = query.toString()
  return encoded ? `?${encoded}` : ''
}

const branchQuery = (branchId: number | null | undefined) =>
  branchId == null ? '' : `?branch_id=${encodeURIComponent(String(branchId))}`

export async function fetchCurrentShift(branchId?: number | null): Promise<ShiftState> {
  const query = branchQuery(branchId)
  const state = await route<ShiftState>(
    `shifts:current:${query}`,
    () => apiFetch('GET', `/api/shifts/current${query}`),
    null,
  )
  // route() resolves null when it has no answer (offline, no local fallback).
  // Null must NOT read as "registered" -- that would skip the prompt for the
  // rest of the day. Throwing keeps the caller's catch in charge.
  if (!state) throw new Error('Could not read the current shift')
  return state
}

export type OpenShiftInput = {
  branchId?: number | null
  branchName?: string | null
  openingFloatUsd: number | null
  openingFloatKhr: number | null
  openingNote?: string | null
}

export async function openShift(input: OpenShiftInput): Promise<ShiftState> {
  const openingFloatUsd = optionalShiftCount(input.openingFloatUsd, 'Opening USD count')
  const openingFloatKhr = optionalShiftCount(input.openingFloatKhr, 'Opening KHR count')
  // isWrite = true: no local race, no cached answer. The server's UNIQUE index
  // is the arbiter of "once a day", so this call must actually reach it.
  const state = await route<ShiftState>(
    'shifts:open',
    () => apiFetch('POST', '/api/shifts/open', {
      branch_id: input.branchId ?? null,
      branch_name: input.branchName ?? null,
      opening_float_usd: openingFloatUsd,
      opening_float_khr: openingFloatKhr,
      opening_note: input.openingNote ?? null,
    }),
    null,
    true,
  )
  // already_registered on the response means another tab or device won the
  // race. That is a success, not a conflict: today IS registered, which is all
  // the caller needs in order to stop prompting.
  if (!state) throw new Error('Could not register the shift')
  return state
}

export type CloseShiftInput = {
  shiftId?: number
  expectedRevision?: number
  actorId?: number | string
  closedAt?: string
  branchId?: number | null
  // Null is "not counted" and is accepted by the Worker: ending a shift is
  // never gated on the drawer count. See shiftClosingCounts.
  closingCountedUsd: number | null
  closingCountedKhr: number | null
  additionalCashUsd?: number | null
  additionalCashKhr?: number | null
  closingNote?: string | null
}

export async function closeShift(input: CloseShiftInput): Promise<ShiftState> {
  const closingCountedUsd = optionalShiftCount(input.closingCountedUsd, 'Closing USD count')
  const closingCountedKhr = optionalShiftCount(input.closingCountedKhr, 'Closing KHR count')
  if (!input.shiftId || input.expectedRevision == null) throw new Error('The exact shift and revision are required')
  const state = await shiftWrite<ShiftState>(
    `shifts:close:${input.shiftId}`,
    () => shiftMutationFetch('POST', `/api/shifts/${input.shiftId}/close`, {
      expected_revision: input.expectedRevision,
      // The live POS close carries no closing time: the server stamps its own
      // clock, so a device running seconds fast can no longer be refused with
      // "Closing time cannot be in the future." An explicit closedAt (a chosen
      // historic moment) is still sent as typed.
      ...(input.closedAt ? { closed_at: input.closedAt } : {}),
      closing_counted_usd: closingCountedUsd,
      closing_counted_khr: closingCountedKhr,
      ...(input.additionalCashUsd !== undefined ? { additional_cash_usd: optionalShiftCount(input.additionalCashUsd, 'Added cash (USD)') } : {}),
      ...(input.additionalCashKhr !== undefined ? { additional_cash_khr: optionalShiftCount(input.additionalCashKhr, 'Added cash (KHR)') } : {}),
      closing_note: input.closingNote ?? null,
    }, input.actorId),
    null,
    true,
    input.actorId,
  )
  // already_closed is likewise not an error -- the shift was already ended and
  // the first count stands untouched. The caller just stops showing End Shift.
  if (!state) throw new Error('Could not end the shift')
  return state
}

export async function fetchShiftPolicy(): Promise<ShiftPolicy> {
  const policy = await route<ShiftPolicy>('shifts:policy', () => apiFetch('GET', '/api/shifts/policy'), null)
  if (!policy) throw new Error('Could not read shift policy')
  return policy
}

/**
 * The longest shift search GET /api/shifts accepts (the Worker answers 400
 * past it), so both shift search boxes stop typing there instead of sending a
 * request that can only fail.
 */
export const SHIFT_SEARCH_MAX_LENGTH = 80
/** One pause for both shift search boxes (Reports picker, history popup). */
export const SHIFT_SEARCH_DEBOUNCE_MS = 250

export async function listShifts(filters: {
  page?: number
  pageSize?: number
  branchId?: number | null
  userId?: number | string | null
  from?: string
  to?: string
  openedFrom?: string
  openedTo?: string
  limit?: number
  /**
   * Cashier name or shift ID, matched by the Worker (case-insensitive
   * substring of user_name or shift_code) BEFORE paging, so page totals are
   * the totals of the search. Blank means no search and sends no `q`.
   */
  q?: string
} = {}, options: { fresh?: boolean } = {}): Promise<ShiftListResult> {
  const query = queryString({
    branch_id: filters.branchId,
    user_id: filters.userId,
    from: filters.from,
    to: filters.to,
    openedFrom: filters.openedFrom,
    openedTo: filters.openedTo,
    limit: filters.limit ?? 50,
    page: filters.page,
    page_size: filters.pageSize,
    q: filters.q?.trim(),
  })
  // Explicit user/event refresh discards only this list read's cache/in-flight
  // ownership. Keep the normal actor-fenced transport and write invalidation.
  // The search is part of the query string and therefore of the channel: two
  // searches never share a cached page.
  const channel = `shifts:list:${query}`
  if (options.fresh) cacheInvalidate(channel)
  const result = await route<ShiftListResult>(channel, () => apiFetch('GET', `/api/shifts${query}`), null)
  if (!result) throw new Error('Could not read shift history')
  return result
}

export async function fetchShiftHistory(id: number): Promise<ShiftHistoryResult> {
  const result = await apiFetch('GET', `/api/shifts/${id}/history`) as ShiftHistoryResult
  if (!result) throw new Error('Could not read shift amendments')
  return result
}

/** Open shifts left on an earlier day: the Worker answers it only to an administrator or a holder of the late-close grant. */
export type ForgottenShiftsResult = { shifts: Shift[]; scope: 'forgotten' }

export async function listForgottenShifts(filters: { branchId?: number | null } = {}, options: { fresh?: boolean } = {}): Promise<ForgottenShiftsResult> {
  const query = queryString({ forgotten: 1, branch_id: filters.branchId })
  const channel = `shifts:forgotten:${query}`
  if (options.fresh) cacheInvalidate(channel)
  const result = await route<ForgottenShiftsResult>(channel, () => apiFetch('GET', `/api/shifts${query}`), null)
  if (!result) throw new Error('Could not read shifts left open')
  return result
}

/** One account with shifts, as GET /api/shifts/people names it: its status, its last shift and how many shift records it has. */
export type ShiftPersonStatus = 'open' | 'left_open' | 'closed'
export type ShiftPerson = {
  user_id: number
  user_name: string | null
  status: ShiftPersonStatus
  shift_count: number
  last: {
    id: number
    business_date: string
    opened_at: string
    closed_at: string | null
    cancelled_at: string | null
    branch_id: number | null
    branch_name: string | null
    branch_active: boolean
  }
}
export type ShiftPeopleResult = { people: ShiftPerson[]; scope: 'all' | 'own'; has_more: boolean }

/** The opening level of Shift history: one row per account with a shift the caller may see. */
export async function listShiftPeople(filters: { branchId?: number | null } = {}, options: { fresh?: boolean } = {}): Promise<ShiftPeopleResult> {
  const query = queryString({ branch_id: filters.branchId })
  const channel = `shifts:people:${query}`
  if (options.fresh) cacheInvalidate(channel)
  const result = await route<ShiftPeopleResult>(channel, () => apiFetch('GET', `/api/shifts/people${query}`), null)
  if (!result) throw new Error('Could not read shift people')
  return result
}

export type AmendShiftInput = {
  actorId?: number | string
  expectedRevision: number
  reason: string
  /** Left out when the opening time is not being changed: only an administrator may change it. */
  openedAt?: string
  openingFloatUsd: number | null
  openingFloatKhr: number | null
  additionalCashUsd?: number | null
  additionalCashKhr?: number | null
  openingNote?: string | null
  /** The shift's closing time (null on an open shift). */
  closedAt?: string | null
  /** True when closedAt is only here to say the shift is closed and its time is not being changed: it is not sent. */
  closedAtUnchanged?: boolean
  closingCountedUsd?: number | null
  closingCountedKhr?: number | null
  closingNote?: string | null
}

export async function amendShift(id: number, input: AmendShiftInput): Promise<{ shift: Shift }> {
  if ((input.openedAt && shiftTimestampIsFuture(input.openedAt)) || (input.closedAt && shiftTimestampIsFuture(input.closedAt))) throw new Error('Shift time cannot be in the future.')
  const openingFloatUsd = optionalShiftCount(input.openingFloatUsd, 'Opening USD count')
  const openingFloatKhr = optionalShiftCount(input.openingFloatKhr, 'Opening KHR count')
  // Optional even on a closed shift: a shift ended without a count keeps that
  // fact through an amendment instead of gaining a fabricated 0.
  const closingCountedUsd = input.closedAt == null
    ? null
    : optionalShiftCount(input.closingCountedUsd, 'Closing USD count')
  const closingCountedKhr = input.closedAt == null
    ? null
    : optionalShiftCount(input.closingCountedKhr, 'Closing KHR count')
  const result = await shiftWrite<{ shift: Shift }>(
    `shifts:amend:${id}`,
    () => shiftMutationFetch('PATCH', `/api/shifts/${id}`, {
      expected_revision: input.expectedRevision,
      reason: input.reason,
      ...(input.openedAt ? { opened_at: input.openedAt } : {}),
      opening_float_usd: openingFloatUsd,
      opening_float_khr: openingFloatKhr,
      ...(input.additionalCashUsd !== undefined ? { additional_cash_usd: optionalShiftCount(input.additionalCashUsd, 'Added cash (USD)') } : {}),
      ...(input.additionalCashKhr !== undefined ? { additional_cash_khr: optionalShiftCount(input.additionalCashKhr, 'Added cash (KHR)') } : {}),
      opening_note: input.openingNote ?? null,
      ...(input.closedAtUnchanged ? {} : { closed_at: input.closedAt ?? null }),
      closing_counted_usd: closingCountedUsd,
      closing_counted_khr: closingCountedKhr,
      closing_note: input.closingNote ?? null,
    }, input.actorId),
    null,
    true,
    input.actorId,
  )
  if (!result?.shift) throw new Error('Could not amend shift')
  return result
}

export type CloseShiftByIdInput = {
  actorId?: number | string
  expectedRevision: number
  /** Left out for an employee: the Worker stamps its own clock, and an employee never chooses a time. */
  closedAt?: string
  // Optional for the same reason as CloseShiftInput's: the historic close in
  // the Shifts popup is the same close.
  closingCountedUsd: number | null
  closingCountedKhr: number | null
  additionalCashUsd?: number | null
  additionalCashKhr?: number | null
  closingNote?: string | null
  /** The late-close reason. Left out for a same-day close, so that body is unchanged. */
  reason?: string | null
}

/** `shift` is null on a replayed close the caller may no longer read: the Worker then answers only { id, status, closed_at, replayed }. */
export type CloseShiftByIdResult = {
  shift: Shift | null
  already_closed: boolean
  is_open: false
  replayed?: true
}

type ReplayedCloseBody = { id?: unknown; status?: unknown; replayed?: unknown }

export async function closeShiftById(id: number, input: CloseShiftByIdInput): Promise<CloseShiftByIdResult> {
  if (input.closedAt && shiftTimestampIsFuture(input.closedAt)) throw new Error('Closing time cannot be in the future.')
  const closingCountedUsd = optionalShiftCount(input.closingCountedUsd, 'Closing USD count')
  const closingCountedKhr = optionalShiftCount(input.closingCountedKhr, 'Closing KHR count')
  const result = await shiftWrite<CloseShiftByIdResult & ReplayedCloseBody>(
    `shifts:close:${id}`,
    () => shiftMutationFetch('POST', `/api/shifts/${id}/close`, {
      expected_revision: input.expectedRevision,
      ...(input.closedAt ? { closed_at: input.closedAt } : {}),
      closing_counted_usd: closingCountedUsd,
      closing_counted_khr: closingCountedKhr,
      additional_cash_usd: optionalShiftCount(input.additionalCashUsd, 'Added cash (USD)'),
      additional_cash_khr: optionalShiftCount(input.additionalCashKhr, 'Added cash (KHR)'),
      closing_note: input.closingNote ?? null,
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
    }, input.actorId),
    null,
    true,
    input.actorId,
  )
  if (result && !result.shift && result.replayed === true && result.status === 'closed') return { shift: null, already_closed: true, is_open: false, replayed: true }
  if (!result?.shift) throw new Error('Could not close shift')
  return result
}

export type ReopenShiftInput = {
  actorId?: number | string
  expectedRevision: number
  reason: string
  openingFloatUsd: number | null
  openingFloatKhr: number | null
  openingNote?: string | null
}

export type ReopenShiftResult = {
  shift: Shift
  reopened_from_shift_id: number
}

export async function reopenShift(id: number, input: ReopenShiftInput): Promise<ReopenShiftResult> {
  const openingFloatUsd = optionalShiftCount(input.openingFloatUsd, 'Opening USD count')
  const openingFloatKhr = optionalShiftCount(input.openingFloatKhr, 'Opening KHR count')
  const result = await shiftWrite<ReopenShiftResult>(
    `shifts:reopen:${id}`,
    () => shiftMutationFetch('POST', `/api/shifts/${id}/reopen`, {
      expected_revision: input.expectedRevision,
      reason: input.reason,
      opening_float_usd: openingFloatUsd,
      opening_float_khr: openingFloatKhr,
      opening_note: input.openingNote ?? null,
    }, input.actorId),
    null,
    true,
    input.actorId,
  )
  if (!result?.shift) throw new Error('Could not reopen shift')
  return result
}

export type CancelShiftResult = {
  shift: Shift
  cancelled: true
}

export async function cancelShift(id: number, expectedRevision: number, reason: string, actorId?: number | string): Promise<CancelShiftResult> {
  const result = await shiftWrite<CancelShiftResult>(
    `shifts:cancel:${id}`,
    () => shiftMutationFetch('POST', `/api/shifts/${id}/cancel`, {
      expected_revision: expectedRevision,
      reason,
    }, actorId),
    null,
    true,
    actorId,
  )
  if (!result?.shift) throw new Error('Could not cancel shift')
  return result
}
