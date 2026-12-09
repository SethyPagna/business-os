import { Hono } from 'hono'
import { getDb, type D1Compat } from '../lib/db'
import { phoneSearchAccessOf } from '../lib/phoneAccess'
import { searchableColumnSql } from '../lib/phoneSearchGuard'
import { CLIENT_TIMESTAMP_MAX_FUTURE_SKEW_MS } from '../lib/clientTimestamp'
import { requireAuth, type SessionUser } from '../lib/auth'
import { BUSINESS_TZ_FORWARD, BUSINESS_UTC_OFFSET_MINUTES, businessToday, localTodayExpr } from '../lib/businessDateWindow'
import { parseContinuousReadWindow, continuousReadWindowSql } from '../lib/continuousReadWindow'
import { hasAnyPermission, hasPermission, isAdminControlUser } from '../lib/permissions'
import { isLateClose, lateAmendmentReason, lateCloseBounds, lateReason } from '../lib/shiftLateClose'
import { getPlanLimits } from '../lib/planTier'
import { holdsCostViewGrant } from '../lib/acquisitionCostAccess'
import { loadTelegramConfig, scheduleTelegramShiftOverview, scheduleTelegramShiftReport, sendTelegramShiftReport, sendTelegramStaleShiftAlert, type ShiftReportAction, type ShiftReportOptions, type ShiftReportSession } from '../lib/telegram'
import { firstCharacters } from '../lib/telegramLang'
import {
  loadShiftCloseDrift, loadShiftCloseFigures, loadShiftFigures, loadShiftReconciliation, parseShiftCloseFigures,
  applyShiftTimeReview, gateShiftFiguresCosts, readShiftCloseInputsDigest, readShiftTimeReview, shiftCloseInputsDigestSql, shiftLastActivityMs, SHIFT_REVIEW, TIME_REVIEW_MEMO_PREFIX, newShiftReadMemo,
  type ShiftReadMemo, type ShiftTimeReview, type ShiftCloseDrift, type ShiftCloseFigures, type ShiftCloseInputsDigest, type ShiftFigures, type ShiftFiguresWithoutCosts, type ShiftReconciliation,
} from '../lib/shiftReconciliation'
import type { Env } from '../index'
import { RIEL_CASH_NOT_HUNDREDS, rielCashAmountValid } from '../lib/saleStatusResolution'
import { branchEffectRefusal, branchRedirectGuard, branchRedirectGuardRefusal, branchRedirectTarget, isBranchRedirectGuardError, requestBranchEffect, type BranchEffect } from '../lib/branchRedirectWrite'

// shiftPre: the shift row and the policy the replay middleware below ALREADY read for this request (wave 3, M9 step 3). The close handlers take them
// instead of reading both again, which saves two D1 calls of the 50 a Free invocation has. Same request, a few milliseconds apart: the close's own
// revision guard (UPDATE ... WHERE revision=@revision AND closed_at IS NULL) is what decides a race, never this read.
const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser; shiftPre?: { shift: ShiftDbRow; policy?: ShiftPolicy } } }>()
app.use('*', requireAuth)

// The existing immutable audit row is the receipt, committed in the same D1
// batch as the transition. No separate receipt write can lose a committed ack.
function mutationRequest(body: Record<string, unknown>, target: number) {
  if (typeof body.client_request_id !== 'string') return undefined
  const canonical = JSON.stringify(Object.fromEntries(Object.entries(body).sort(([a], [b]) => a.localeCompare(b))))
  return { id: body.client_request_id, target, canonical }
}

app.use('*', async (c, next) => {
  const match = c.req.path.match(/\/(\d+)(?:\/(close|reopen|cancel))?$/)
  const legacyClose = c.req.method === 'POST' && (c.req.path === '/close' || c.req.path.endsWith('/shifts/close'))
  if ((!match && !legacyClose) || !['POST', 'PATCH'].includes(c.req.method)) return next()
  const action = legacyClose ? 'close' : match?.[2] || (c.req.method === 'PATCH' ? 'amend' : '')
  if (!action) return next()
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const user = c.get('user'); const denied = shiftPermissionError(c, user); if (denied) return denied
  if (legacyClose && (!Number.isInteger(body.shift_id) || Number(body.shift_id) <= 0 || !Number.isInteger(body.expected_revision) || Number(body.expected_revision) < 0 || !body.client_request_id)) {
    return c.json({ error: 'Refresh the app before closing. The exact shift, revision and request identity are required.', code: 'client_request_id_required' }, 400)
  }
  if (body.client_request_id == null) return next() // older clients retain revision protection
  if (typeof body.client_request_id !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(body.client_request_id)) {
    return c.json({ error: 'Invalid shift request identity.' }, 400)
  }
  // Cancel is administrator-only, refused before any row is read (as in the handler), so a missing
  // id and a hidden one get the same answer.
  if (action === 'cancel' && !canManageShifts(user)) return c.json({ error: 'Shift permission is required.' }, 403)
  const db = getDb(c.env); const target = await readShiftById(db, legacyClose ? Number(body.shift_id) : Number(match?.[1]))
  if (!target) return c.json({ error: 'Shift not found.' }, 404)
  // Visibility comes before the replay lookup: a receipt this account earned while the shift was
  // visible (shop_wide, since switched back) must not hand the row back. Cancel is skipped: only
  // an administrator reaches it here, and an administrator sees every shift.
  // No branch-activity check here: a committed receipt replays even after its
  // branch was retired, and each handler decides what an inactive branch
  // allows (N7 -- close and cancel yes, amend and reopen no).
  let policyRead: ShiftPolicy | undefined
  const replay = async (forShift = false) => {
    const receipt = await db.prepare(`SELECT entity_id, details FROM audit_logs
      WHERE +user_id = CAST(@actor AS INTEGER) AND action=@action AND json_valid(details)
        AND json_extract(details,'$.request.id')=@requestId ORDER BY id DESC LIMIT 1`)
      .get<{ entity_id: string; details: string }>({ actor: user.id, action: `shift.${action}`, requestId: body.client_request_id })
    if (!receipt) return null
    if (forShift && Number(receipt.entity_id) !== target.id) return null
    const request = JSON.parse(receipt.details).request
    if (JSON.stringify(request) !== JSON.stringify(mutationRequest(body, target.id))) return c.json({ error: 'Shift request identity was reused with different values.' }, 409)
    const saved = await readShiftById(db, Number(receipt.entity_id))
    if (!saved) return c.json({ error: 'Committed shift could not be read back.' }, 503)
    if (action === 'close' && policyRead && !canSeeShift(user, policyRead, target)) return c.json({ id: saved.id, status: saved.cancelled_at ? 'cancelled' : saved.closed_at ? 'closed' : 'open', closed_at: saved.closed_at, replayed: true }, 200)
    return c.json({ shift: await reconciledShift(c.env, user, saved), mutation_committed: true,
      ...(action === 'close' ? { already_closed: true, is_open: false } : {}),
      ...(action === 'cancel' ? { cancelled: true } : {}),
      ...(action === 'reopen' ? { reopened_from_shift_id: target.id } : {}),
    }, 200)
  }
  if (action !== 'cancel') {
    policyRead = await readShiftPolicy(db)
    const visible = action === 'close' ? canSeeShiftToClose(user, policyRead, target) : canSeeShift(user, policyRead, target)
    if (!visible) {
      // A grant holder's retry of a late close it committed: the row is closed now and no longer theirs to see, but the receipt is
      // theirs (this account, this request id, and only for this very shift: another shift answers 404 as an unknown id does).
      // The answer is the minimal one (id, status, closed_at), never the row.
      if (action === 'close' && holdsLateClose(user)) { const prior = await replay(true); if (prior) return prior }
      return c.json({ error: 'Shift not found.' }, 404)
    }
  }
  c.set('shiftPre', { shift: target, policy: policyRead })
  // The same split the handlers enforce, applied before the replay lookup so
  // a caller who may not act cannot probe a receipt: amend follows
  // canAmendShift (any shifts user), and close, reopen and cancel stay with
  // the owner or an administrator.
  const permitted = action === 'amend' ? canAmendShift(user, target) : action === 'close' ? canCloseShift(user, target, Date.now()) : canMutateShift(user, target)
  if (!permitted) return c.json(action === 'close' && isOpenOnEarlierDay(target, Date.now()) ? SHIFT_LATE_NOT_PERMITTED : { error: 'Shift permission is required.' }, 403)
  const prior = await replay(); if (prior) return prior
  await next()
  // A concurrent exact retry may reach the revision guard before its peer's
  // commit is visible. Re-read the immutable receipt after the handler.
  if (c.res.status >= 409) {
    const committed = await replay()
    if (committed) c.res = committed
    else if (c.res.status === 409) {
      const latest = await readShiftById(db, target.id)
      // A different committed revision (or existing continuation) makes the
      // frozen CAS impossible. This is authoritative rejection, not an
      // endlessly pending timeout that traps the operator in Retry.
      if (latest && (latest.revision !== Number(body.expected_revision) || (action === 'reopen' && latest.has_reopened_child))) {
        c.res = c.json({ error: 'Shift changed concurrently. Reload and try again.', code: 'shift_request_superseded', outcome: 'rejected' }, 409)
      }
    }
  }
})

export type ShiftScopeMode = 'per_account' | 'shop_wide'
export type ShiftPolicy = { scope_mode: ShiftScopeMode; admin_exempt: boolean }
export type ShiftRow = {
  id: number; shift_code: string; scope_mode: ShiftScopeMode; user_id: number; user_name: string | null
  branch_id: number | null; branch_name: string | null; business_date: string; opened_at: string
  opening_float_usd: number | null; opening_float_khr: number | null; opening_note: string | null; closed_at: string | null
  additional_cash_usd: number; additional_cash_khr: number
  closing_counted_usd: number | null; closing_counted_khr: number | null; closing_note: string | null
  closed_by_user_id: number | null; closed_by_user_name: string | null; revision: number
  parent_shift_id: number | null; reopen_reason: string | null
  reopened_by_user_id: number | null; reopened_by_user_name: string | null
  cancelled_at: string | null; cancelled_by_user_id: number | null
  cancelled_by_user_name: string | null; cancel_reason: string | null
}
type ShiftDbRow = ShiftRow & { has_reopened_child: number; amendment_count: number; branch_active: number }
export type ShiftCapabilities = { can_edit: boolean; can_close: boolean; can_reopen: boolean; can_cancel: boolean }
export type ShiftResponseRow = ShiftRow & { capabilities: ShiftCapabilities; amendment_count: number; branch_active: boolean }
/** A presented row plus the close bound (`closeBoundFor` below): the opening of
 *  the segment that follows an OPEN row, null on a row that cannot be closed. */
export type ShiftPresentedRow = ShiftResponseRow & { close_before: string | null }

/**
 * ---- The EDITED badge: how many CORRECTIONS this shift record carries ----
 *
 * `shift_session_amendments` is the before/after journal for everything that
 * ever moved a shift row, so a plain COUNT(*) would badge every closed shift
 * as edited -- the close writes a row there, and so do the cancel and the
 * reopen. An edit is a CORRECTION of a recorded fact, so the three lifecycle
 * transitions are excluded by what their own snapshots say:
 *
 *   * a reopen (and the replacement opened after a cancellation) is the only
 *     kind whose before/after describe two DIFFERENT rows, so the shift_code
 *     differs;
 *   * a cancellation is the only kind whose after-snapshot is cancelled;
 *   * a close is the only kind that turns a null closed_at into a real one.
 *
 * Counted across the whole LINEAGE, not the one row: a reopened shift is one
 * record to the owner (one list row -- see the list read), and an edit made on
 * an earlier segment must still light the badge on it. The chain is walked
 * upwards through parent_shift_id, which is at most a handful of rows.
 *
 * Mirrors the sale rows' Edited badge (lib/saleRecords.ts), which counts
 * `sale_amendments` the same way and for the same reason.
 */
const AMENDMENT_COUNT_SQL = `(SELECT COUNT(*) FROM shift_session_amendments amend
    WHERE amend.shift_session_id IN (
      WITH RECURSIVE lineage(segment_id) AS (
        SELECT shift_sessions.id
        UNION ALL
        SELECT older.parent_shift_id FROM shift_sessions older
          JOIN lineage ON older.id = lineage.segment_id WHERE older.parent_shift_id IS NOT NULL)
      SELECT segment_id FROM lineage)
      AND json_valid(amend.before_json) AND json_valid(amend.after_json)
      AND json_extract(amend.before_json, '$.shift_code') = json_extract(amend.after_json, '$.shift_code')
      AND json_extract(amend.after_json, '$.cancelled_at') IS NULL
      AND NOT (json_extract(amend.before_json, '$.closed_at') IS NULL
        AND json_extract(amend.after_json, '$.closed_at') IS NOT NULL))`

/**
 * ---- A shift outlives its branch (N7, cutover blocker) --------------------
 *
 * The Shop -> LC Store cutover retires Shop as the inactive "Old Shop". Every
 * read here used to require `branches.is_active = 1`, so that day all of
 * Shop's shift history would have vanished from the list and answered 404 on
 * its own detail. A shift is a record of a drawer that existed; whether the
 * branch still trades decides only what may happen NEXT:
 *
 *   * reads (list, history, /current carry-over)        always;
 *   * OPEN a new shift                                   active branch only;
 *   * CLOSE / CANCEL a shift still open on it            allowed, so a drawer
 *     left open when the branch was retired never traps its cashier or the
 *     administrator who has to end it;
 *   * AMEND / REOPEN a shift on a retired branch         refused with the why
 *     (branch inactive) and the where (the record stays readable in Shift
 *     history), because both rewrite or extend a branch that no longer trades.
 *
 * Identity is the branch id. The label is the `branch_name` the row stored at
 * open (0116) -- never today's branches.name, which after the cutover reads
 * "Old Shop" for shifts the staff knew as "Shop". The rename cascade
 * (lib/branchWrites.ts branchNameSnapshotStatements) does not touch
 * shift_sessions, so that stored label is never rewritten.
 *
 * Derived, like has_reopened_child: storedShift strips it, so it never enters
 * an amendment snapshot. A NULL branch (single-branch till) is active.
 */
const BRANCH_ACTIVE_SQL = `CASE WHEN shift_sessions.branch_id IS NULL OR EXISTS (SELECT 1 FROM branches active_branch
    WHERE active_branch.id = shift_sessions.branch_id AND active_branch.is_active = 1) THEN 1 ELSE 0 END`
/**
 * An earlier day's shift its opener never closed (open, not cancelled, the last segment of its lineage), on any branch. The opener
 * is blocked from registering today until it is closed (owner, 29 Nov 2026: close it first; others not affected). One text for the
 * open INSERT and the continuation INSERT, so the two cannot disagree with GET /current's own-row arm (readPreviousOpen).
 */
function ownOpenEarlierDaySql(userParam: string, scopeParam: string, openedAtParam: string): string {
  return `SELECT 1 FROM shift_sessions stale WHERE +stale.scope_mode = ${scopeParam}
      AND stale.user_id = ${userParam}
      AND stale.business_date < date(${openedAtParam},'${BUSINESS_TZ_FORWARD}')
      AND stale.closed_at IS NULL AND stale.cancelled_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM shift_sessions later WHERE later.parent_shift_id = stale.id)`
}
/** Aborts the open batch (SQLite reports the bad JSON path verbatim) unless
 * the branch is still active at commit. A NULL branch is a single-branch till. */
const OPEN_BRANCH_ACTIVE_GUARD_SQL = `SELECT CASE WHEN @branchId IS NULL OR EXISTS (SELECT 1 FROM branches
    WHERE id = @branchId AND is_active = 1) THEN 1 ELSE json_extract('[1]', '$[shift_open_branch_inactive]') END`
function isOpenBranchInactiveError(error: unknown): boolean {
  return /bad JSON path: ['"]\$\[shift_open_branch_inactive\]['"]/i.test(error instanceof Error ? error.message : String(error))
}
/** The refusal for AMEND/REOPEN on a retired branch: why, and where the record still is. */
function inactiveBranchRefusal(shift: ShiftRow) {
  const branch = shift.branch_name || `#${shift.branch_id}`
  return {
    error: `Branch "${branch}" is no longer active, so this shift is read-only. It stays in Shift history; open a new shift at an active branch instead.`,
    code: 'shift_branch_inactive',
    branch_id: shift.branch_id,
    branch_name: shift.branch_name,
  }
}

const SHIFT_COLUMNS = `id, shift_code, scope_mode, user_id, user_name, branch_id, branch_name, business_date,
  opened_at,
  CASE WHEN opening_float_usd_registered=1 THEN opening_float_usd ELSE NULL END AS opening_float_usd,
  CASE WHEN opening_float_khr_registered=1 THEN opening_float_khr ELSE NULL END AS opening_float_khr,
  opening_note, additional_cash_usd, additional_cash_khr,
  closed_at, closing_counted_usd, closing_counted_khr, closing_note,
  closed_by_user_id, closed_by_user_name, revision,
  parent_shift_id, reopen_reason, reopened_by_user_id, reopened_by_user_name,
  cancelled_at, cancelled_by_user_id, cancelled_by_user_name, cancel_reason,
  EXISTS (SELECT 1 FROM shift_sessions child WHERE child.parent_shift_id=shift_sessions.id) AS has_reopened_child,
  ${AMENDMENT_COUNT_SQL} AS amendment_count,
  ${BRANCH_ACTIVE_SQL} AS branch_active`

function parseBranchId(value: unknown): number | null {
  if (value == null || String(value).trim() === '') return null
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : null
}
function branchIdFrom(c: { req: { query: (k: string) => string | undefined; header: (k: string) => string | undefined } }): number | null {
  return parseBranchId(c.req.query('branch_id') ?? c.req.header('X-Branch-Id'))
}
function bodyBranchId(body: Record<string, unknown>, fallback: number | null): number | null {
  return body.branch_id == null || String(body.branch_id).trim() === '' ? fallback : parseBranchId(body.branch_id)
}
/**
 * ---- The counted drawer at CLOSE is a record, not a gate -----------------
 *
 * Owner ruling (Sep 6 2026): "closing shift is only a breakdown for admins in
 * reports and so on ... it is not calculated in the internal system, it is
 * calculated only for shift report". A cashier who cannot make the drawer
 * agree, or who has not counted it at all, must still be able to end the
 * shift, because nothing downstream of a shift depends on the count.
 *
 * So a blank/absent count is ACCEPTED and stored as NULL (the column has
 * always been nullable and every reader already prints "—" for it), while a
 * value that is not a non-negative number is still a 400. Opening registration
 * now uses this same strict blank/null distinction.
 *
 * There is no variance rule anywhere on this path. counted − expected is
 * computed for the report (lib/shiftReconciliation.ts) and printed; it never
 * decides whether the close is allowed.
 */
function countedMoney(value: unknown): { ok: true; value: number | null } | { ok: false } {
  if (value == null) return { ok: true, value: null }
  if (typeof value !== 'number' && typeof value !== 'string') return { ok: false }
  if (typeof value === 'string' && value.trim() === '') return { ok: true, value: null }
  const n = Number(typeof value === 'string' ? value.trim() : value)
  return Number.isFinite(n) && n >= 0 ? { ok: true, value: Math.round(n * 100) / 100 } : { ok: false }
}
/** Additional change used is an optional non-negative inflow. Blank means no cash
 * was added, so it is stored as numeric zero and never changes the opening or
 * closing registration. */
function additionalMoney(value: unknown): { ok: true; value: number } | { ok: false } {
  const parsed = countedMoney(value)
  return parsed.ok ? { ok: true, value: parsed.value ?? 0 } : parsed
}
/** Counted riel is drawer cash: whole 100-riel notes (owner, 27 Oct 2026; lib/saleStatusResolution.ts). */
const RIEL_COUNT_REFUSAL = { error: 'Riel cash counts must be whole 100 riel notes.', code: RIEL_CASH_NOT_HUNDREDS }
function optionalText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}
function requiredReason(value: unknown): string | null {
  const reason = optionalText(value)
  return reason && reason.length <= 500 ? reason : null
}
/**
 * The ACTOR SNAPSHOT written onto a shift row and its audit line. The
 * account's username, not its display name: the id is the source of truth,
 * the username is the stable handle a rename cascades through, and a display
 * name is free text that can be changed to anything by the person it names.
 * `user.name` remains the fallback only for accounts that carry no username.
 */
function displayName(user: SessionUser): string | null { return user.username || user.name || null }
/** The account a time review names: the username, never a phone number or an email. */
function reviewerName(user: SessionUser): string { return displayName(user) ?? `#${user.id}` }
function canUseShifts(user: SessionUser): boolean { return hasAnyPermission(user, ['pos', 'sales']) }
function shiftPermissionError(c: { json: (body: object, status: 403) => Response }, user: SessionUser): Response | null {
  return canUseShifts(user) ? null : c.json({ error: 'You do not have permission to use shifts.' }, 403)
}
/** An ACTIVE branch -- the only kind a new shift may be opened on, and the only
 * kind the POS /current prompt runs against. */
async function resolveBranch(db: D1Compat, branchId: number | null): Promise<{ id: number; name: string } | null> {
  if (branchId == null) return null
  return (await db.prepare('SELECT id, name FROM branches WHERE id=@id AND is_active=1').get<{ id: number; name: string }>({ id: branchId })) ?? null
}
type BranchState = { id: number; name: string; is_active: number }
/** One branch, retired or not. */
async function readBranchState(db: D1Compat, branchId: number): Promise<BranchState | null> {
  return (await db.prepare('SELECT id, name, is_active FROM branches WHERE id=@id').get<BranchState>({ id: branchId })) ?? null
}
export type RetiredBranch = { branch_id: number; branch_name: string; successor_branch_id: number | null; successor_branch_name: string | null }
/**
 * What /current tells a till still pointed at a retired branch: the branch, and
 * the ACTIVE branch that took over from it (branches.successor_branch_id,
 * migration 0223), so the POS can offer "switch to LC Store". No successor (or
 * a successor that is itself retired) answers null and the POS offers a reload.
 * The successor read is guarded: a schema without 0223 simply has none.
 */
async function retiredBranchFor(db: D1Compat, branch: BranchState): Promise<RetiredBranch> {
  let successor: { id: number; name: string } | undefined
  try {
    successor = await db.prepare(`SELECT successor.id, successor.name FROM branches retired
      JOIN branches successor ON successor.id = retired.successor_branch_id AND successor.is_active = 1
      WHERE retired.id = @id`).get<{ id: number; name: string }>({ id: branch.id })
  } catch { successor = undefined }
  return { branch_id: branch.id, branch_name: branch.name, successor_branch_id: successor?.id ?? null, successor_branch_name: successor?.name ?? null }
}
/** The caller's OWN drawer still open on a branch, any business day (the last
 * segment of its lineage) -- what /current offers on a retired branch so it
 * can be closed. */
async function readOwnOpenOnBranch(db: D1Compat, userId: number, branchId: number) {
  return db.prepare(`SELECT ${SHIFT_COLUMNS} FROM shift_sessions
    WHERE user_id = @userId AND branch_id = @branchId
      AND closed_at IS NULL AND cancelled_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM shift_sessions later WHERE later.parent_shift_id = shift_sessions.id)
    ORDER BY opened_at DESC, id DESC LIMIT 1`).get<ShiftDbRow>({ userId, branchId })
}
/** Any branch, retired or not -- for READ filters and for naming the till a
 * close request came from. See BRANCH_ACTIVE_SQL. */
async function branchExists(db: D1Compat, branchId: number): Promise<boolean> {
  return !!(await db.prepare('SELECT id FROM branches WHERE id=@id').get<{ id: number }>({ id: branchId }))
}
/**
 * D1/SQLite datetime columns are written without a timezone suffix
 * ("YYYY-MM-DD HH:MM:SS", always UTC by SQLite's own convention -- see
 * lib/auth.ts's asUtc and the same idiom in lib/salesAnalytics.ts). Passing
 * that bare form straight to `new Date()` parses it as LOCAL time, which is
 * harmless in the deployed Worker (workerd always runs UTC) but silently
 * wrong anywhere the route runs on a non-UTC host -- this file's own pure
 * test harness among them, where it read a shift opened seven hours before
 * local midnight as if it were opened seven hours before UTC midnight and
 * failed the business-date check on a shift the caller had every right to
 * amend. Every raw D1 timestamp goes through this before arithmetic.
 */
/**
 * ---- Device clocks are not the time authority ---------------------------
 *
 * A device clock a few seconds fast must not stop a shift from being ended, so
 * a requested time up to CLIENT_TIMESTAMP_MAX_FUTURE_SKEW_MS (lib/clientTimestamp)
 * ahead of the server is what the client meant by "now" and is clamped to the
 * server's now; only a time further ahead is a genuine future timestamp and is
 * still refused. A missing closed_at on the close route means "now" and is
 * stamped server-side. Who may choose an EARLIER time is closeTimeVerdict's rule.
 */
function withinServerClock(requestedMs: number, now: number): number | null {
  if (!Number.isFinite(requestedMs) || requestedMs > now + CLIENT_TIMESTAMP_MAX_FUTURE_SKEW_MS) return null
  return Math.min(requestedMs, now)
}
/**
 * ---- Who may choose an earlier close time --------------------------------
 *
 * A shift's drawer is the sales, returns and expenses recorded between its
 * opening and its closing (lib/shiftReconciliation), at second resolution and
 * half open. A close at or before the second of one of those records leaves it
 * in no shift's expected cash, so choosing such a time hides money. A cashier's
 * close therefore may not fall at or before the drawer's latest record, nor more
 * than the client-clock tolerance before the server's now (409 with a code the
 * app translates, nothing written). An administrator may pick any time from the
 * opening on; that close is stored with the review code `closed_at_earlier_time`
 * and the Telegram report says it was closed at an earlier time by them.
 *
 * Owner, 14 Oct 2026: an employee closes now and never picks a past time, however
 * old the shift is. An employee never edits a time afterwards either (PATCH /:id
 * answers shift_time_admin_only); an administrator's edit is judged by
 * timeReviewAfterEdit.
 */
const CLOSE_TIME_REFUSALS = {
  beforeActivity: { code: 'shift_close_before_last_activity', error: 'Close the shift after its last sale, return or expense. An earlier time is not allowed.' },
  tooEarly: { code: 'shift_close_too_early', error: 'Close the shift now. A close time more than 5 minutes in the past needs an administrator.' },
} as const
/** `closedAtMs` is the instant to stamp: the requested one, or the second after the last record when the request fell in that very second. */
type CloseTimeVerdict = { earlier: boolean; refusal: (typeof CLOSE_TIME_REFUSALS)[keyof typeof CLOSE_TIME_REFUSALS] | null; closedAtMs: number }
/**
 * A late close (an earlier-day row ended today, lib/shiftLateClose) reads the last activity only inside the shift's own day and
 * before the next segment opens (`until`), the same single statement with a bound, and is never "too early": the chosen time is
 * on that earlier day by design.
 */
type LateCloseWindow = { until: string }
async function closeTimeVerdict(env: Env, user: SessionUser, shift: ShiftRow, requestedMs: number, nowMs: number, late?: LateCloseWindow): Promise<CloseTimeVerdict> {
  const last = late ? await shiftLastActivityMs(env, shift, nowMs, { until: late.until }) : await shiftLastActivityMs(env, shift, nowMs)
  // A close that lands in the same second as the last record is the till closing right after its last sale, not a
  // chosen earlier time: it is stamped the second after that record (never before it) instead of being refused.
  const closedAtMs = last != null && Math.floor(requestedMs / 1000) === Math.floor(last / 1000)
    && (Math.floor(last / 1000) + 1) * 1000 <= nowMs + CLIENT_TIMESTAMP_MAX_FUTURE_SKEW_MS
    ? (Math.floor(last / 1000) + 1) * 1000 : requestedMs
  const beforeActivity = last != null && Math.floor(closedAtMs / 1000) <= Math.floor(last / 1000)
  const tooEarly = !late && closedAtMs < nowMs - CLIENT_TIMESTAMP_MAX_FUTURE_SKEW_MS
  if (!beforeActivity && !tooEarly) return { earlier: false, refusal: null, closedAtMs }
  if (canManageShifts(user)) return { earlier: true, refusal: null, closedAtMs }
  return { earlier: true, refusal: beforeActivity ? CLOSE_TIME_REFUSALS.beforeActivity : CLOSE_TIME_REFUSALS.tooEarly, closedAtMs }
}
/**
 * The standing review a close leaves: the flag when an administrator closed at a time a cashier could not have chosen, plus the flag a
 * reopened segment carries from such a close (it stays until the segment is done), an evaluated empty list otherwise.
 */
async function closeTimeReview(env: Env, shift: ShiftRow, timing: CloseTimeVerdict, actorName: string, memo?: ShiftReadMemo, lateReasonText?: string): Promise<ShiftTimeReview[]> {
  const carried = ((await readShiftTimeReview(env, shift.id, memo)) ?? []).find((entry) => entry.code === SHIFT_REVIEW.reopenedAfterEarlierClose)
  return [...(timing.earlier ? [{ code: SHIFT_REVIEW.earlierClose, by: actorName }] : []),
    ...(lateReasonText ? [{ code: SHIFT_REVIEW.closedLate, by: actorName, reason: lateReasonText }] : []), ...(carried ? [carried] : [])]
}
/** What a segment reopened from `parent` inherits: the review flag of a close made at an earlier time (or one it carried itself). */
async function reopenCarriedReview(env: Env, parent: ShiftRow): Promise<ShiftTimeReview[]> {
  const flagged = ((await readShiftTimeReview(env, parent.id)) ?? [])
    .find((entry) => entry.code === SHIFT_REVIEW.earlierClose || entry.code === SHIFT_REVIEW.reopenedAfterEarlierClose)
  return flagged ? [{ code: SHIFT_REVIEW.reopenedAfterEarlierClose, by: flagged.by }] : []
}
const businessDayStartIso = (businessDate: string) => new Date(Date.parse(`${businessDate}T00:00:00Z`) - BUSINESS_UTC_OFFSET_MINUTES * 60 * 1000).toISOString()
/**
 * ---- What an administrator's time edit leaves behind ---------------------
 *
 * Moving the close earlier, or the opening later, leaves the money records in
 * between outside every shift's half-open window, so no drawer counts them. The
 * edit is allowed (an administrator may correct a time) but is judged here and
 * the verdict is journaled with the edit itself (`time_review` in the amendment's
 * after_json, lib/shiftReconciliation readShiftTimeReview): the closing side by
 * the records from the new close up to the next segment of the same drawer, the
 * opening side by the records from the previous segment's end (or the business
 * day's start) up to the new opening. A side whose time did not move keeps its
 * standing flag; a side that moved is judged afresh, so moving a time back so
 * that nothing is orphaned clears its flag. Null means no time moved: nothing
 * is journaled and the standing review stands.
 */
async function timeReviewAfterEdit(env: Env, db: D1Compat, actorName: string, before: ShiftDbRow, openedAt: string, closedAt: string | null, nowMs: number): Promise<ShiftTimeReview[] | null> {
  const second = (iso: string) => Math.floor(utcMs(iso) / 1000)
  const openedMoved = second(openedAt) !== second(before.opened_at)
  const closedMoved = closedAt != null && before.closed_at != null && second(closedAt) !== second(before.closed_at)
  if (!openedMoved && !closedMoved) return null
  const standing = (await readShiftTimeReview(env, before.id)) ?? []
  const session = storedShift(before)
  let close = standing.find((entry) => entry.code === SHIFT_REVIEW.earlierClose) ?? null
  let open = standing.find((entry) => entry.code === SHIFT_REVIEW.laterOpen) ?? null
  const carried = standing.find((entry) => entry.code === SHIFT_REVIEW.reopenedAfterEarlierClose) ?? null
  const closedLate = standing.find((entry) => entry.code === SHIFT_REVIEW.closedLate) ?? null
  if (closedMoved) {
    const next = await readAdjacentShift(db, session, before.opened_at, 'next')
    const stranded = await shiftLastActivityMs(env, { ...session, opened_at: openedAt }, nowMs, { from: closedAt as string, until: next?.opened_at ?? null })
    close = stranded == null ? null : { code: SHIFT_REVIEW.earlierClose, by: actorName }
  }
  if (openedMoved) {
    let stranded: number | null = null
    if (second(openedAt) > second(before.opened_at)) {
      const previous = await readAdjacentShift(db, session, before.opened_at, 'previous')
      stranded = await shiftLastActivityMs(env, session, nowMs, { from: previous?.closed_at ?? businessDayStartIso(before.business_date), until: openedAt })
    }
    open = stranded == null ? null : { code: SHIFT_REVIEW.laterOpen, by: actorName }
  }
  return [close, closedLate, open, carried].filter((entry): entry is ShiftTimeReview => entry != null)
}
const SHIFT_TIME_ADMIN_ONLY = { code: 'shift_time_admin_only', error: 'Only an administrator can change the opening or closing time of a shift.' } as const
/** The reopened segment copied the parent's count once; a later change to either side would leave it on a stale copy. */
const SHIFT_COUNT_LOCKED_BY_REOPEN = { code: 'shift_count_locked_by_reopen',
  error: 'This shift was reopened, so its closing count can no longer be changed. Correct the count on the reopened shift instead, or ask an administrator.' } as const
const SHIFT_FLOAT_LOCKED_BY_REOPEN = { code: 'shift_opening_float_locked_by_reopen',
  error: 'A reopened shift opens with the cash counted when the earlier part closed, so its opening cash cannot be changed. Count the drawer when this part closes instead, or ask an administrator.' } as const
const sameCountValue = (a: number | null | undefined, b: number | null | undefined, step: number) => (a == null || b == null ? (a ?? null) === (b ?? null) : Math.abs(a - b) < step)
/** Whether an amend asks for a different opening or closing instant (second resolution, the stored text's own). */
function timesChanged(before: ShiftRow, requestedOpenedAt: string, requestedClosedAt: string | null): boolean {
  const sameSecond = (a: string | null, b: string | null) => (a == null || b == null ? a === b : Math.floor(utcMs(a) / 1000) === Math.floor(utcMs(b) / 1000))
  return !sameSecond(requestedOpenedAt, before.opened_at) || !sameSecond(requestedClosedAt, before.closed_at)
}
/**
 * The overlap sentence intervalError gives, with the code the app translates. A close refused because an earlier
 * segment is still there is not something an employee can mend (they pick no time and may not close that drawer), so
 * they are told whose move it is.
 */
function overlapRefusal(message: string, closer?: SessionUser, earlier?: ShiftDbRow | null) {
  if (!message.startsWith('Opening')) return { error: message, code: 'shift_overlaps_next_segment' }
  if (closer && !canManageShifts(closer)) {
    // The earlier shift is the closer's to end when they opened it or hold the late-close grant; then they are told to do it.
    if (holdsLateClose(closer) || (earlier != null && earlier.user_id === closer.id)) {
      return { error: 'Close the earlier shift first.', code: 'shift_earlier_close_first' }
    }
    return { error: 'An administrator must close the earlier shift first.', code: 'shift_earlier_admin_must_close_first' }
  }
  return { error: message, code: 'shift_overlaps_previous_segment' }
}
function utcMs(value: string): number {
  const text = value.trim()
  return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text.replace(' ', 'T') : `${text.replace(' ', 'T')}Z`)
}
function businessDateFor(iso: string): string {
  return new Date(utcMs(iso) + BUSINESS_UTC_OFFSET_MINUTES * 60 * 1000).toISOString().slice(0, 10)
}
/**
 * ---- A shift's ID is its date, its minute and its cashier ----------------
 *
 * Owner, 23 Sep 2026: "ID សម្គាល់: S-20260922-0807-Za ... for ID make it
 * format after time -cashier... no need other things." So the six random hex
 * characters that followed the minute are gone and the cashier the row
 * records (user_name, username first -- see displayName) takes their place:
 * trimmed, whitespace runs joined by '-', at most 24 code points, cut only
 * where a character ends (firstCharacters, the cut every Telegram cap uses)
 * so a Khmer sign, a flag or an emoji is never parted. A row with no cashier
 * name at all is U<user id>.
 *
 * Only NEW rows get this form. A stored shift_code never changes: audit rows,
 * amendment snapshots and Telegram messages already quote the old ones.
 */
const SHIFT_CODE_CASHIER_MAX = 24
export function shiftCodeBase(nowIso: string, cashier: string | null, userId: number): string {
  const local = new Date(utcMs(nowIso) + BUSINESS_UTC_OFFSET_MINUTES * 60 * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  const name = firstCharacters((cashier ?? '').trim().replace(/\s+/g, '-'), SHIFT_CODE_CASHIER_MAX)
  return `S-${local.getUTCFullYear()}${p(local.getUTCMonth() + 1)}${p(local.getUTCDate())}-${p(local.getUTCHours())}${p(local.getUTCMinutes())}-${name || `U${userId}`}`
}
/**
 * shift_code is UNIQUE (migration 0116) and one cashier can start two rows in
 * one minute: a second branch, or a reopen or replacement right after the
 * first. The first keeps the plain ID and each later one takes the lowest free
 * -2, -3, ... The test is exact membership, so a code that only LOOKS like a
 * suffix -- cashier "za-2" beside cashier "za" -- is just another taken code.
 */
export function freeShiftCode(base: string, taken: readonly string[]): string {
  const used = new Set(taken)
  if (!used.has(base)) return base
  let n = 2
  while (used.has(`${base}-${n}`)) n += 1
  return `${base}-${n}`
}
/** Both writers (a new shift and a continuation) take their ID here. LIKE only
 * narrows the read: its ASCII case folding and a % or _ inside a cashier name
 * can add candidates but never drop one, and freeShiftCode compares exactly.
 * A peer that takes the same ID between this read and the write meets the
 * UNIQUE index: on the same till the open answers already_registered, on the
 * same parent the continuation answers its conflict. Only one account opening
 * two tills in the same instant is left with the error, and its retry takes the
 * next suffix. */
async function nextShiftCode(db: D1Compat, nowIso: string, cashier: string | null, userId: number): Promise<string> {
  const base = shiftCodeBase(nowIso, cashier, userId)
  const taken = await db.prepare(`SELECT shift_code FROM shift_sessions
    WHERE shift_code = @base OR shift_code LIKE @base || '-%'`).all<{ shift_code: string }>({ base })
  return freeShiftCode(base, taken.map((row) => row.shift_code))
}

export function canManageShifts(user: SessionUser): boolean {
  return isAdminControlUser(user)
}

/**
 * ---- O8: a shift row is cash, so it is not public to the shop ------------
 *
 * Every row carries an opening float and a counted drawer, so listing all of
 * them to anyone holding the `pos` permission published each cashier's till
 * to their colleagues. A caller sees:
 *
 *   - their OWN shifts, always;
 *   - shop_wide shifts, when the shop runs on `shift_scope_mode=shop_wide`
 *     (migration 0118) -- such a shift belongs to the branch by definition,
 *     which is what that setting means;
 *   - everything, if they hold the shift-review capability. That is the SAME
 *     capability that already gates cancel (canManageShifts), not a new one.
 *
 * `shift_admin_exempt` is the other half of 0118 and is unchanged: it decides
 * whether an admin must register a shift, not what an admin may read.
 *
 * The clause is SQL, not a filter applied after the read, so a hidden row
 * never leaves D1; and a caller-supplied `user_id` narrows within it and can
 * never widen it.
 *
 * Every route that addresses ONE shift by id holds the same line: history,
 * amend, close, live close and reopen answer 404 "Shift not found." for a shift
 * canSeeShift refuses -- never 403, which would confirm the id exists -- and do
 * so before the action's own permission or state checks. Cancel is
 * administrator-only and refused before any row is read; an administrator sees
 * every shift.
 */
function shiftVisibility(user: SessionUser, policy: ShiftPolicy) {
  const reviewer = canManageShifts(user)
  const shopWide = policy.scope_mode === 'shop_wide'
  return {
    reviewer,
    scope: reviewer || shopWide ? 'all' as const : 'own' as const,
    clause: `(@reviewer = 1 OR shift_sessions.user_id = @selfId
      OR (@shopWide = 1 AND shift_sessions.scope_mode = 'shop_wide'))`,
    params: { reviewer: reviewer ? 1 : 0, selfId: user.id, shopWide: shopWide ? 1 : 0 },
  }
}
function canSeeShift(user: SessionUser, policy: ShiftPolicy, shift: ShiftRow): boolean {
  return canManageShifts(user) || shift.user_id === user.id
    || (policy.scope_mode === 'shop_wide' && shift.scope_mode === 'shop_wide')
}
/** What the late close and the close form's reads may reach: every row canSeeShift allows, plus an OPEN earlier-day row for a grant holder. Never amend. */
function canSeeShiftToClose(user: SessionUser, policy: ShiftPolicy, shift: ShiftRow): boolean {
  return canSeeShift(user, policy, shift) || (isOpenOnEarlierDay(shift, Date.now()) && holdsLateClose(user))
}
/** An open shift whose Cambodia business day is before today: the one kind of row a late close may end. */
function isOpenOnEarlierDay(shift: ShiftRow, nowMs: number): boolean {
  return !shift.closed_at && !shift.cancelled_at && isLateClose(shift.business_date, businessToday(nowMs))
}
/** The "Close forgotten shifts" grant, read strictly (hasPermission is === true); an administrator always holds it. */
function holdsLateClose(user: SessionUser): boolean {
  return canManageShifts(user) || hasPermission(user, 'shift_close_forgotten')
}
const SHIFT_LATE_NOT_PERMITTED = { code: 'shift_late_close_not_permitted', error: 'Only the cashier who opened it, an administrator, or someone allowed can close it.' } as const
const SHIFT_LATE_REASON_REQUIRED = { code: 'shift_late_reason_required', error: 'A late close needs a reason.' } as const
const SHIFT_LATE_OUTSIDE_DAY = { code: 'shift_late_close_outside_day', error: "Pick a time on the shift's own day." } as const
const SHIFT_LATE_NOT_COUNTED = { code: 'shift_late_close_not_counted', error: 'Today is already open, so this earlier shift is closed without a cash count.' } as const
const SHIFT_LATE_NEEDS_REASON = { code: 'shift_late_close_needs_reason', error: "Update the app to close an earlier day's shift." } as const
/** Who may end this row: its cashier, an administrator, or (for an open earlier-day row) a holder of the late-close grant. */
function canCloseShift(user: SessionUser, shift: ShiftRow, nowMs: number): boolean {
  return canMutateShift(user, shift) || (isOpenOnEarlierDay(shift, nowMs) && holdsLateClose(user))
}
/** The row as it is STORED, which is what a before/after snapshot must hold:
 * the two derived columns above are answers about the row, not fields of it,
 * and writing them into before_json/after_json would make every amendment
 * diff carry a count of itself. */
function storedShift(shift: ShiftDbRow): ShiftRow {
  const { has_reopened_child: _hasReopenedChild, amendment_count: _amendmentCount, branch_active: _branchActive, ...stored } = shift
  return stored
}
function canMutateShift(user: SessionUser, shift: ShiftRow): boolean {
  return canManageShifts(user) || shift.user_id === user.id
}
/**
 * ---- Who may AMEND a shift record (owner ruling, Sep 14 2026) ------------
 *
 * "shift should be aditable for employees. it just leaves record basially
 * each shift have record shown one row last row of each record. like sales
 * record for any change, before and after."
 *
 * Amending is therefore NOT an ownership privilege. Any account that may use
 * shifts at all -- the same pos/sales tier that opens and closes one in POS,
 * already required by `shiftPermissionError` on every route here -- may
 * correct any shift record it can reach, exactly as a cashier may edit a sale
 * they did not ring up. The correction is not silent: it writes a before/after
 * row in `shift_session_amendments` and an audit line naming the actor.
 *
 * What did NOT widen: CANCEL stays administrator-only (canManageShifts), and
 * the CLOSE and REOPEN lifecycle transitions stay with the shift owner or an
 * administrator (canMutateShift) -- they end and restart a working shift
 * rather than correct a record of one. A cancelled row is not amendable at
 * all; its amendment would have nothing left to correct.
 */
function canAmendShift(user: SessionUser, shift: ShiftRow): boolean {
  return canUseShifts(user) && !shift.cancelled_at
}
/** `policy` makes can_edit exact (the amend follows canSeeShift). Without it a row is taken as seen when it is the caller's own, the caller is an administrator, or it is a shop-wide row. */
function responseShift(user: SessionUser, row: ShiftDbRow, policy?: ShiftPolicy): ShiftResponseRow {
  const shift = storedShift(row)
  const reach = policy ? canSeeShift(user, policy, shift) : canManageShifts(user) || shift.user_id === user.id || shift.scope_mode === 'shop_wide'
  const cancelled = !!shift.cancelled_at; const canMutate = canMutateShift(user, shift) && !cancelled
  // Absent (a row read without SHIFT_COLUMNS) is treated as active, the
  // behaviour every such caller had before N7.
  const branchActive = row.branch_active == null || Number(row.branch_active) === 1
  return { ...shift, amendment_count: Number(row.amendment_count) || 0, branch_active: branchActive, capabilities: {
    can_edit: canAmendShift(user, shift) && branchActive && reach,
    can_close: (canMutate || (!cancelled && holdsLateClose(user) && isOpenOnEarlierDay(shift, Date.now()))) && !shift.closed_at,
    can_reopen: canMutate && branchActive && !!shift.closed_at && !row.has_reopened_child
      && shift.business_date === businessDateFor(new Date().toISOString()),
    can_cancel: canManageShifts(user) && !cancelled && !row.has_reopened_child,
  } }
}
/**
 * ---- The instant a close of THIS row must not pass ----------------------
 *
 * A row that is still open can be closed from the Shifts popup as well as
 * from POS, and `intervalError` refuses a closing time later than the opening
 * of the segment that FOLLOWS it (409 "Closing time overlaps the next shift
 * segment."). The popup's close form used to prefill the current minute, so
 * for any stale open row with a later segment -- one forgotten day plus
 * today, or two forgotten days -- the default press was always refused.
 *
 * The bound is read with `readAdjacentShift(..., 'next')`, the very query the
 * close is validated against, so the prefill and the check cannot disagree.
 * `/current` already states this bound beside the ONE carry-over row it
 * offers the POS (see that handler). This one rides on the row itself,
 * because the Shifts popup closes rows `/current` never names.
 *
 * The CLOSED majority of a list costs nothing: a closed or cancelled row
 * cannot be closed at all, so it answers null without touching D1.
 */
async function closeBoundFor(db: D1Compat, shift: ShiftRow): Promise<string | null> {
  if (shift.closed_at || shift.cancelled_at) return null
  return (await readAdjacentShift(db, shift, shift.opened_at, 'next'))?.opened_at ?? null
}
/** `responseShift` plus that bound -- the presented row every surface which
 * OFFERS a close returns (the list, the record read and its segments, and the
 * write responses the popup replaces its selected row from), so none of them
 * can lose it and leave the next close prefilled with a moment the Worker
 * refuses. */
async function presentShift(db: D1Compat, user: SessionUser, row: ShiftDbRow): Promise<ShiftPresentedRow> {
  const shift = responseShift(user, row)
  return { ...shift, close_before: await closeBoundFor(db, shift) }
}
function batchChanges(value: unknown): number {
  return Number((value as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0)
}
function transitionAuditSql(): string {
  return `INSERT INTO audit_logs (user_id,user_name,action,entity,entity_id,details,table_name,record_id,old_value,new_value,device_name)
    SELECT @actorId,@actorName,@action,'shift_session',CAST(@shiftId AS TEXT),@details,'shift_session',CAST(@shiftId AS TEXT),@oldValue,@newValue,@deviceName
    WHERE changes()=1`
}
function openAuditSql(): string {
  return `INSERT INTO audit_logs (user_id,user_name,action,entity,entity_id,details,table_name,record_id,old_value,new_value,device_name)
    SELECT @actorId,@actorName,'shift.open','shift_session',CAST(id AS TEXT),@details,'shift_session',CAST(id AS TEXT),NULL,@newValue,@deviceName
    FROM shift_sessions WHERE changes()=1 AND shift_code=@shiftCode`
}
function continuationAuditSql(): string {
  return `INSERT INTO audit_logs (user_id,user_name,action,entity,entity_id,details,table_name,record_id,old_value,new_value,device_name)
    SELECT @actorId,@actorName,@action,'shift_session',CAST(id AS TEXT),@details,'shift_session',CAST(id AS TEXT),@oldValue,@newValue,@deviceName
    FROM shift_sessions WHERE changes()=1 AND shift_code=@shiftCode`
}
export async function readShiftPolicy(db: D1Compat): Promise<ShiftPolicy> {
  const rows = await db.prepare("SELECT key, value FROM settings WHERE key IN ('shift_scope_mode', 'shift_admin_exempt')").all<{ key: string; value: string }>()
  const values = Object.fromEntries(rows.map((row) => [row.key, row.value]))
  return {
    scope_mode: values.shift_scope_mode === 'shop_wide' ? 'shop_wide' : 'per_account',
    admin_exempt: values.shift_admin_exempt == null ? true : values.shift_admin_exempt !== 'false',
  }
}
/** A branch-filtered till also sees a shift opened under "All branches" (branch_id NULL), the exact-branch row first. */
async function readCurrent(db: D1Compat, policy: ShiftPolicy, userId: number, branchId: number | null) {
  const accountClause = policy.scope_mode === 'per_account' ? 'AND user_id = @userId' : ''
  return db.prepare(`SELECT ${SHIFT_COLUMNS} FROM shift_sessions
    WHERE scope_mode = @scopeMode ${accountClause}
      AND business_date = ${localTodayExpr()}
      AND (branch_id IS @branchId OR (@branchId IS NOT NULL AND branch_id IS NULL))
    ORDER BY (branch_id IS NULL) ASC, opened_at DESC, id DESC LIMIT 1`).get<ShiftDbRow>({ scopeMode: policy.scope_mode, userId, branchId })
}
/**
 * ---- The shift left OPEN on an earlier business day ----------------------
 *
 * A cashier who never pressed End Shift yesterday could not close it from the
 * POS at all: `readCurrent` answers with today only, so /current returned
 * `shift: null` and nothing in the payload carried the id that
 * `POST /:id/close` (which already accepts any business date) needs.
 *
 * This is a SECOND query on purpose. Widening `readCurrent` to reach back in
 * time would delete the daily prompt the owner ruled must always appear --
 * yesterday's row would answer as "current", `needs_registration` would go
 * false, and `POST /open` would return `already_registered` on that stale row
 * instead of creating today's. So the carry-over is reported ALONGSIDE the
 * prompt, never instead of it.
 *
 * Scope, branch and continuation rules are the list read's: cancelled rows are
 * not offered, and a segment that has already been continued is not either --
 * the row that stands for the record is the last one of its lineage.
 *
 * OLDEST first, not most recent: intervalError refuses to close a later
 * segment while an earlier one is still open, so with two stale days the only
 * order the POS can drain is oldest to newest.
 *
 * Read for EVERY caller, exempt administrators included: the exemption decides
 * whether an account is PROMPTED to register its own day, never what it may
 * close, and under shop_wide an administrator is the only account that may end
 * a stale row another cashier left open. /current reports the row together
 * with the close bound the Worker itself will enforce (see the handler), so
 * the client never has to guess a closing time that comes back 409.
 *
 * The caller's OWN stale row is offered from whichever branch the till now runs, active or retired (N7, and the owner's rule of
 * 29 Nov 2026: whoever opened an earlier day's shift closes it before registering today, on any branch). The POS can no longer
 * select a retired branch (/current refuses an inactive one), so without this the only way to end that drawer would be an
 * administrator finding it in Reports. The caller's own rows come first, then the oldest, so the blocking row is the one offered.
 */
async function readPreviousOpen(db: D1Compat, policy: ShiftPolicy, userId: number, branchId: number | null) {
  // `+scope_mode` (here and in readStaleDrawersToAlert) keeps the planner on the open-shift / business_date indexes: without it migration 0306's (scope_mode, user_id, ...) index
  // wins on two equalities and walks every shift the account ever opened. Pinned by test-migration-0306-shift-adjacent-indexes-pure.cjs.
  const accountClause = policy.scope_mode === 'per_account' ? 'AND user_id = @userId' : ''
  return db.prepare(`SELECT ${SHIFT_COLUMNS} FROM shift_sessions
    WHERE +scope_mode = @scopeMode
      AND business_date < ${localTodayExpr()}
      AND closed_at IS NULL AND cancelled_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM shift_sessions later WHERE later.parent_shift_id = shift_sessions.id)
      AND ((((branch_id IS @branchId OR (@branchId IS NOT NULL AND branch_id IS NULL))) ${accountClause})
        OR user_id = @userId)
    ORDER BY (user_id = @userId) DESC, business_date ASC, opened_at ASC, id ASC LIMIT 1`)
    .get<ShiftDbRow>({ scopeMode: policy.scope_mode, userId, branchId })
}
/**
 * What /current offers for the earlier-day row, and what a refused open hands back, from one place. `must_close` is the opener's
 * obligation (owner A96/A97): the account that opened it must close it before it can register today, whatever the branch. Any other
 * account is offered the row (when it may close it) and is not blocked by it. An exempt administrator is never gated by a shift.
 */
function carryOverBody(user: SessionUser, offered: ShiftDbRow | null | undefined, closeBefore: { opened_at: string } | null | undefined, exempt: boolean) {
  return {
    previous_open_shift: offered ? { ...responseShift(user, offered), late_close: true, must_close: offered.user_id === user.id && !exempt } : null,
    previous_open_close_before: offered ? closeBefore?.opened_at ?? null : null,
  }
}
function ddmmyyyy(businessDate: string): string {
  const [year, month, day] = businessDate.split('-')
  return `${day}/${month}/${year}`
}
/**
 * The 409 for an opener who still holds an earlier day's open shift: names the row (with its close bound) so a stale tab can show
 * the close form. Read only on this refusal, so the ordinary open pays no extra call. Null when the row is gone by now (closed in
 * another tab): the caller answers the generic "changed, reload" instead.
 */
async function closePreviousShiftFirstRefusal(db: D1Compat, user: SessionUser, policy: ShiftPolicy, branchId: number | null) {
  const own = await readPreviousOpen(db, policy, user.id, branchId)
  if (!own || own.user_id !== user.id) return null
  const closeBefore = await readAdjacentShift(db, own, own.opened_at, 'next')
  return { error: `Close your shift from ${ddmmyyyy(own.business_date)} first.`, code: 'close_previous_shift_first',
    ...carryOverBody(user, own, closeBefore, false) }
}
/**
 * The earlier-day drawers this registration leaves behind for the first time. A drawer that another registration
 * (not a reopen or replacement) already followed was announced then, so staying open another day says nothing more.
 */
async function readStaleDrawersToAlert(db: D1Compat, policy: ShiftPolicy, userId: number, branchId: number | null, newShiftId: number) {
  const accountClause = policy.scope_mode === 'per_account' ? 'AND user_id = @userId' : ''
  // Shop-wide, a registration on another branch is not the registration that left THIS branch's drawer behind.
  const seenClause = policy.scope_mode === 'per_account'
    ? 'AND seen.user_id = shift_sessions.user_id'
    : `AND (seen.branch_id IS shift_sessions.branch_id OR (${BRANCH_ACTIVE_SQL}) = 0)`
  return db.prepare(`SELECT ${SHIFT_COLUMNS} FROM shift_sessions
    WHERE +scope_mode = @scopeMode
      AND business_date < ${localTodayExpr()}
      AND closed_at IS NULL AND cancelled_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM shift_sessions later WHERE later.parent_shift_id = shift_sessions.id)
      AND ((((@branchId IS NULL AND branch_id IS NULL) OR branch_id = @branchId) ${accountClause})
        OR (user_id = @userId AND branch_id IS NOT NULL AND (${BRANCH_ACTIVE_SQL}) = 0))
      AND NOT EXISTS (SELECT 1 FROM shift_sessions seen
        WHERE seen.id != @newShiftId AND seen.parent_shift_id IS NULL AND seen.scope_mode = shift_sessions.scope_mode
          AND seen.opened_at > shift_sessions.opened_at ${seenClause})
    ORDER BY business_date ASC, opened_at ASC, id ASC LIMIT 5`)
    .all<ShiftDbRow>({ scopeMode: policy.scope_mode, userId, branchId, newShiftId })
}
async function readShiftById(db: D1Compat, id: number) {
  return db.prepare(`SELECT ${SHIFT_COLUMNS} FROM shift_sessions WHERE id = @id`).get<ShiftDbRow>({ id })
}
async function readChild(db: D1Compat, id: number) {
  return db.prepare(`SELECT ${SHIFT_COLUMNS} FROM shift_sessions WHERE parent_shift_id = @id LIMIT 1`).get<ShiftDbRow>({ id })
}
/**
 * Every segment of ONE shift record, oldest first. A reopen -- and the
 * replacement opened after a cancellation -- writes a new row that points at
 * the segment it continues (`parent_shift_id`, migration 0123), and the owner
 * reads the whole chain as one shift. One child per parent is an invariant of
 * the continuation insert (its NOT EXISTS guard), so this is a list, not a
 * tree; the step cap and the seen check only keep a corrupted chain from
 * looping forever.
 */
const MAX_SHIFT_SEGMENTS = 20
async function readLineage(db: D1Compat, shift: ShiftDbRow): Promise<ShiftDbRow[]> {
  const chain = [shift]
  while (chain.length < MAX_SHIFT_SEGMENTS) {
    const parentId = chain[0].parent_shift_id
    if (parentId == null) break
    const parent = await readShiftById(db, parentId)
    if (!parent || chain.some((segment) => segment.id === parent.id)) break
    chain.unshift(parent)
  }
  while (chain.length < MAX_SHIFT_SEGMENTS) {
    const child = await readChild(db, chain[chain.length - 1].id)
    if (!child || chain.some((segment) => segment.id === child.id)) break
    chain.push(child)
  }
  return chain
}
async function readShiftByCode(db: D1Compat, shiftCodeValue: string) {
  return db.prepare(`SELECT ${SHIFT_COLUMNS} FROM shift_sessions WHERE shift_code = @shiftCode LIMIT 1`).get<ShiftDbRow>({ shiftCode: shiftCodeValue })
}
/**
 * The segment before / after `openedAt` in the same scope. Two parts, both so the read does not grow with the history of stored shifts:
 *  1. the id is picked by a narrow inner SELECT whose WHERE is written for migration 0306's indexes (scope + branch + opened_at for a shop-wide shift,
 *     scope + user + branch + opened_at for a per-account one): the branch and user tests are chosen here instead of the (@x IS NULL AND ...) OR forms, which no index
 *     can seek, and the walk stops at the first row (LIMIT 1);
 *  2. the wide SHIFT_COLUMNS row (its lineage / amendment / branch subselects) is then read for that ONE id. Selected directly with ORDER BY, SQLite computes those
 *     columns for every candidate before sorting (measured: 8 rows per stored shift).
 * The rows, their order (opened_at, then id) and the tie-break are exactly the old statement's. Pinned by test-migration-0306-shift-adjacent-indexes-pure.cjs.
 */
async function readAdjacentShift(db: D1Compat, shift: ShiftRow, openedAt: string, direction: 'previous' | 'next') {
  const comparison = direction === 'previous' ? '<' : '>='
  const ordering = direction === 'previous' ? 'DESC' : 'ASC'
  const branchClause = shift.branch_id == null ? 'branch_id IS NULL' : 'branch_id = @branchId'
  const userClause = shift.scope_mode === 'shop_wide' ? '' : 'AND user_id = @userId'
  return db.prepare(`SELECT ${SHIFT_COLUMNS} FROM shift_sessions
    WHERE id = (SELECT id FROM shift_sessions
      WHERE scope_mode = @scopeMode ${userClause} AND ${branchClause}
        AND id != @id AND cancelled_at IS NULL
        AND opened_at ${comparison} @openedAt
      ORDER BY opened_at ${ordering}, id ${ordering} LIMIT 1)`).get<ShiftDbRow>({
      id: shift.id, scopeMode: shift.scope_mode, ...(shift.branch_id == null ? {} : { branchId: shift.branch_id }),
      ...(shift.scope_mode === 'shop_wide' ? {} : { userId: shift.user_id }), openedAt,
    })
}
/** The opening of the segment that follows a row, as one correlated scalar subquery: the SAME rule readAdjacentShift(..., 'next') (so intervalError) uses -- same scope, user for a
 * per-account shift, branch, not itself, not cancelled, opened_at >= its own, earliest first with the id as tie-break -- written for the 0306 partial indexes (a CASE, because an OR on
 * the user test would defeat them). It rides in the ONE list statement, so the count of statements does not grow with the rows. */
const NEXT_OPENING_SQL = `CASE WHEN shift_sessions.scope_mode = 'shop_wide'
  THEN (SELECT nx.opened_at FROM shift_sessions nx WHERE nx.scope_mode = 'shop_wide' AND nx.branch_id IS shift_sessions.branch_id AND nx.id != shift_sessions.id AND nx.cancelled_at IS NULL AND nx.opened_at >= shift_sessions.opened_at ORDER BY nx.opened_at ASC, nx.id ASC LIMIT 1)
  ELSE (SELECT nx.opened_at FROM shift_sessions nx WHERE nx.scope_mode = shift_sessions.scope_mode AND nx.user_id = shift_sessions.user_id AND nx.branch_id IS shift_sessions.branch_id AND nx.id != shift_sessions.id AND nx.cancelled_at IS NULL AND nx.opened_at >= shift_sessions.opened_at ORDER BY nx.opened_at ASC, nx.id ASC LIMIT 1) END`
async function intervalError(db: D1Compat, shift: ShiftRow, openedAt: string, closedAt: string | null, known?: { next: ShiftDbRow | null }, seen?: { previous: ShiftDbRow | null }): Promise<string | null> {
  // `known.next` is a next segment the caller already read for this very shift and opening: the same statement is not sent twice.
  const [previous, next] = await Promise.all([
    readAdjacentShift(db, shift, openedAt, 'previous'),
    known ? known.next : readAdjacentShift(db, shift, openedAt, 'next'),
  ])
  if (seen) seen.previous = previous ?? null
  if (previous && (!previous.closed_at || utcMs(previous.closed_at) > utcMs(openedAt))) {
    return 'Opening time overlaps the previous shift segment.'
  }
  if (next && (!closedAt || utcMs(closedAt) > utcMs(next.opened_at))) {
    return 'Closing time overlaps the next shift segment.'
  }
  return null
}
async function writeContinuation(db: D1Compat, user: SessionUser, parent: ShiftDbRow, input: {
  reason: string; floatUsd: number | null; floatKhr: number | null; note: string | null; deviceName: string | null
  /** The instant the new segment opens at; the moment of writing when absent. */
  openedAt?: string
  /** Review flags the segment starts with, journaled on its first row (a reopen after an earlier-time close). */
  timeReview?: ShiftTimeReview[]
  afterCancellation: boolean; auditAction: 'shift.reopen' | 'shift.open_after_cancel'
  request?: ReturnType<typeof mutationRequest>
  /** A registration (not a reopen): writes no row while this account still holds an earlier day's open shift. */
  ownStaleGuard?: { userId: number; scopeMode: ShiftScopeMode }
}): Promise<{ changed: boolean; shift?: ShiftDbRow; conflict: boolean }> {
  const nowIso = new Date().toISOString(); const actorName = displayName(user)
  const openedAt = input.openedAt ?? nowIso
  // The child is the parent's cashier's shift (the INSERT copies user_id and
  // user_name from the parent), so its ID names that cashier, not the actor.
  const childCode = await nextShiftCode(db, openedAt, parent.user_name, parent.user_id)
  const child = { shiftCode: childCode, parentId: parent.id, expectedRevision: parent.revision, reason: input.reason,
    actorId: user.id, actorName, openedAt, floatUsd: input.floatUsd, floatKhr: input.floatKhr,
    storedFloatUsd: input.floatUsd ?? 0, storedFloatKhr: input.floatKhr ?? 0,
    floatUsdRegistered: input.floatUsd == null ? 0 : 1, floatKhrRegistered: input.floatKhr == null ? 0 : 1,
    note: input.note, deviceName: input.deviceName, afterCancellation: input.afterCancellation ? 1 : 0,
    guardUserId: input.ownStaleGuard?.userId ?? null, guardScopeMode: input.ownStaleGuard?.scopeMode ?? null }
  const parentStored = storedShift(parent)
  const childSnapshot = { shift_code: child.shiftCode, scope_mode: parent.scope_mode, user_id: parent.user_id,
    user_name: parent.user_name, branch_id: parent.branch_id, branch_name: parent.branch_name,
    business_date: parent.business_date, opened_at: child.openedAt, opening_float_usd: child.floatUsd,
    opening_float_khr: child.floatKhr, opening_note: child.note, additional_cash_usd: 0, additional_cash_khr: 0,
    parent_shift_id: parent.id,
    reopen_reason: child.reason, reopened_by_user_id: child.actorId, reopened_by_user_name: child.actorName,
    closed_at: null, cancelled_at: null, revision: 0 }
  let results: unknown[]
  try {
    results = await db.batch([
      { sql: `INSERT INTO shift_sessions (shift_code,scope_mode,user_id,user_name,branch_id,branch_name,business_date,
          opened_at,opening_float_usd,opening_float_khr,opening_float_usd_registered,opening_float_khr_registered,
          opening_note,opened_device_name,parent_shift_id,reopen_reason,
          reopened_by_user_id,reopened_by_user_name)
        SELECT @shiftCode,scope_mode,user_id,user_name,branch_id,branch_name,business_date,
          @openedAt,@storedFloatUsd,@storedFloatKhr,@floatUsdRegistered,@floatKhrRegistered,
          @note,@deviceName,id,@reason,@actorId,@actorName
        FROM shift_sessions parent WHERE id=@parentId AND revision=@expectedRevision
          AND ((@afterCancellation=1 AND cancelled_at IS NOT NULL)
            OR (@afterCancellation=0 AND cancelled_at IS NULL AND closed_at IS NOT NULL))
          AND business_date=date(@openedAt,'${BUSINESS_TZ_FORWARD}')
          AND NOT EXISTS (SELECT 1 FROM shift_sessions child WHERE child.parent_shift_id=parent.id)
          AND (@guardUserId IS NULL OR NOT EXISTS (${ownOpenEarlierDaySql('@guardUserId', '@guardScopeMode', '@openedAt')}))`, params: child },
      { sql: `INSERT INTO shift_session_amendments (shift_session_id,actor_user_id,actor_name,reason,before_json,after_json,created_at)
        SELECT id,@actorId,@actorName,@reason,@beforeJson,@afterJson,@createdAt FROM shift_sessions
        WHERE changes()=1 AND shift_code=@shiftCode`,
        params: { shiftCode: child.shiftCode, actorId: user.id, actorName, reason: input.reason,
          beforeJson: JSON.stringify(parentStored), createdAt: nowIso,
          afterJson: JSON.stringify(input.timeReview?.length ? { ...childSnapshot, time_review: input.timeReview } : childSnapshot) } },
      { sql: continuationAuditSql(), params: { action: input.auditAction, shiftCode: child.shiftCode,
        actorId: user.id, actorName, details: JSON.stringify({ reason: input.reason, parent_shift_id: parent.id, request: input.request }),
        oldValue: JSON.stringify(parentStored), newValue: JSON.stringify(childSnapshot), deviceName: input.deviceName } },
    ])
  } catch (error) {
    if (await readChild(db, parent.id)) return { changed: false, conflict: true }
    throw error
  }
  if (!(batchChanges(results[0]) > 0)) return { changed: false, conflict: true }
  return { changed: true, conflict: false, shift: await readShiftByCode(db, child.shiftCode) }
}
/**
 * The drawer breakdown for one shift, from the ONE shared definition
 * (lib/shiftReconciliation.ts) the Telegram report also calls. Returned with
 * the close and with the reads so the close dialog, the shift summary and the
 * bot message cannot print three different expected drawers.
 *
 * A failure here returns null rather than throwing: the close has already
 * committed by the time this runs, and losing the receipt-side arithmetic
 * must not turn a successful close into a 500 the cashier will retry.
 */
async function reconciliationFor(env: Env, user: SessionUser, shift: ShiftRow, memo?: ShiftReadMemo): Promise<ShiftReconciliation | null> {
  // Registered counts remain operational records; derived business comparisons
  // belong to the same admin reviewer as figures, including replay responses.
  if (!canManageShifts(user)) return null
  try { return await loadShiftReconciliation(env, shift, Date.now(), { memo }) } catch { return null }
}
/**
 * ---- A closed shift's drawer is the one it closed on (N4) ----------------
 *
 * `reconciliation` on a CLOSED shift is the stored close figures (migration
 * 0237, written in the close batch by writeClose), labelled
 * reconciliation_source='stored'. Anything that moved since -- a tender
 * relabel, a cancel, a settled Not Paid sale, an amended count or window --
 * is `close_drift`: the components that differ and the sales that changed,
 * with today's computed figures beside them. Nothing is hidden and nothing is
 * absorbed.
 *
 * A shift closed before 0237 has no stored row: `reconciliation` is today's
 * computed figures, labelled 'computed', exactly what every read showed
 * before. An OPEN shift is always computed (it has no close yet).
 *
 * Same reviewer gate and same null-on-failure rule as reconciliationFor; the
 * drift (one extra windowed sale read) is attached only where a report is
 * opened -- not to the /current banner.
 */
type ShiftDrawer = {
  reconciliation: ShiftReconciliation | null
  reconciliation_source: 'stored' | 'computed' | null
  close_figures_taken_at: string | null
  close_drift: ShiftCloseDrift | null
}
async function storedCloseFigures(env: Env, shiftId: number): Promise<ShiftCloseFigures | null> {
  try {
    const row = await getDb(env).prepare('SELECT figures_json FROM shift_close_figures WHERE shift_session_id = @id')
      .get<{ figures_json: string }>({ id: shiftId })
    return row ? parseShiftCloseFigures(row.figures_json) : null
  } catch { return null }
}
const noDrawer = (): ShiftDrawer => ({ reconciliation: null, reconciliation_source: null, close_figures_taken_at: null, close_drift: null })
async function drawerFor(env: Env, user: SessionUser, shift: ShiftRow, options: { drift: boolean; closedOn?: CloseFigures | null }, memo?: ShiftReadMemo): Promise<ShiftDrawer> {
  const none = noDrawer()
  if (!canManageShifts(user)) return none
  const nowMs = Date.now()
  // The response of a close that has just committed (wave 3, M9 step 2). reconciledShift already read the inputs digest again and found it unchanged (the close batch
  // proved it at commit), so the drift against "today's" figures is null: no re-computing of the drawer and the sale tenders only to find nothing moved. The stored
  // row is the one that batch inserted (a shift that has one is closed, and only the close writes it), so it is read from what the close computed, not from D1 again.
  // A digest that moved (a write in the milliseconds since the commit), or no figures, take the full path below.
  // Every writer of what the digest reads bumps sale_write_revisions (test-shift-close-digest-census-native.cjs).
  if (options.closedOn && shift.closed_at && shift.id != null) {
    const storedNow = parseShiftCloseFigures(options.closedOn.json)
    if (storedNow) {
      const standing = await readShiftTimeReview(env, shift.id, memo)
      return { reconciliation: applyShiftTimeReview(storedNow.reconciliation, standing), reconciliation_source: 'stored',
        close_figures_taken_at: storedNow.taken_at || null, close_drift: null }
    }
  }
  const [computed, stored] = await Promise.all([
    reconciliationFor(env, user, shift, memo),
    shift.closed_at ? storedCloseFigures(env, shift.id) : Promise.resolve(null),
  ])
  if (!stored) return { ...none, reconciliation: computed, reconciliation_source: computed ? 'computed' : null }
  let drift: ShiftCloseDrift | null = null
  if (options.drift && computed) {
    try { drift = await loadShiftCloseDrift(env, shift, stored, computed, nowMs, memo) } catch { drift = null }
  }
  const standing = await readShiftTimeReview(env, shift.id, memo)
  return { reconciliation: applyShiftTimeReview(stored.reconciliation, standing), reconciliation_source: 'stored',
    close_figures_taken_at: stored.taken_at || null, close_drift: drift }
}
/**
 * The figures to store with a close, as JSON, for the shift AS IT IS BEING
 * CLOSED (its new closed_at, counts and additional cash). Null when they
 * cannot be computed: the close must never fail for the report's sake, and a
 * close without stored figures reads exactly like a pre-0237 one ("computed").
 */
type CloseFigures = { json: string; digest: ShiftCloseInputsDigest; digestValue: string; memo: ShiftReadMemo }
async function closeFiguresFor(env: Env, closing: ShiftRow, extraReviewCodes: readonly string[] = [], timeReviewFrom?: ShiftReadMemo): Promise<CloseFigures | null> {
  try {
    const nowMs = Date.now()
    // The digest FIRST: whatever moves after this read is caught at commit
    // (writeClose's inputs guard), including a write landing mid-computation.
    const digest = shiftCloseInputsDigestSql(closing, nowMs)
    const digestValue = await readShiftCloseInputsDigest(env, digest)
    // This attempt's memo is made here, after the digest, and travels with the figures: once the close has committed and the digest still reads the same, the
    // response reuses what this attempt read (expenses, courier payouts, cash config) instead of reading the same rows again.
    const memo = newShiftReadMemo()
    const figures = await loadShiftCloseFigures(env, closing, nowMs, { extraReviewCodes, memo, timeReviewFrom })
    if (!figures || typeof figures !== 'object' || !digestValue) return null
    const json = JSON.stringify(figures)
    // D1 rows stay well under its size limit: past ~512 KB keep the drawer and drop the fingerprint.
    return { json: json.length <= 512_000 ? json : JSON.stringify({ ...figures, sales: null }), digest, digestValue, memo }
  } catch { return null }
}
function isCloseInputsChangedError(error: unknown): boolean {
  return /bad JSON path: ['"]\$\[shift_close_inputs_changed\]['"]/i.test(error instanceof Error ? error.message : String(error))
}
/**
 * The shift REPORT figures -- sales, COGS, profit, delivery and the expense
 * split, from lib/shiftReconciliation.ts.
 *
 * ADMIN ONLY, like the derived drawer comparison above. Registered opening,
 * additional and closing counts remain visible on authorized operational rows.
 * The report and the comparison use the same existing reviewer identity as
 * cancel and cross-cashier reads (canManageShifts); within the report, COGS,
 * profit and removal loss additionally follow the View product costs grant
 * (gateShiftFiguresCosts), the one switch every cost surface answers to.
 *
 * Absent from the LIST read and from /current on purpose: each call runs the
 * sales kernel over the window, and neither a page of shifts nor a polled
 * banner is a report. It is attached where a report is actually opened -- the
 * per-shift history read -- and to the close response that renders the same
 * summary.
 *
 * Null on failure, for the same reason as the reconciliation: the close has
 * already committed, and losing the report half must never fail the request.
 */
async function figuresFor(env: Env, user: SessionUser, shift: ShiftRow, memo?: ShiftReadMemo): Promise<ShiftFigures | ShiftFiguresWithoutCosts | null> {
  if (!canManageShifts(user)) return null
  // Who reads the report is shift management (administrator); whether COGS, profit and removal loss are in it is the View product costs grant (an
  // administrator always holds it, so today nothing changes; a reader without it would get the cost keys absent).
  try { return gateShiftFiguresCosts(await loadShiftFigures(env, shift, Date.now(), memo), holdsCostViewGrant(user)) } catch { return null }
}
type ReconciledShift = ShiftPresentedRow & ShiftDrawer & {
  figures?: ShiftFigures | ShiftFiguresWithoutCosts | null
  /** Set when the invocation had no calls left for the report figures: the shift is closed, the figures are on its history read. */
  figures_pending?: true
}
async function reconciledShift(env: Env, user: SessionUser, row: ShiftDbRow, options: { closedOn?: CloseFigures | null; timeReview?: ShiftTimeReview[] } = {}): Promise<ReconciledShift> {
  const shift = await presentShift(getDb(env), user, row)
  // The presentation after the commit is ONE phase: the drawer and the figures read the same expenses, courier payouts, cash config and time review side by
  // side, so they share one statement each (lib/shiftReconciliation.ts ShiftReadMemo). Made here, after the commit, so it can never reach the digest.
  const memo: ShiftReadMemo = new Map()
  let closedOn = options.closedOn ?? null
  if (closedOn && shift.closed_at && shift.id != null && canManageShifts(user)) {
    // ONE digest read decides it: the close batch proved this digest at commit, so while it still reads the same nothing the figures stand on has moved since, and what
    // the closing attempt read (expenses, courier payouts, cash config) is still what D1 holds. The time review is the one thing the close itself changed: it is the
    // review the close journaled, not the one the attempt read before it. A digest that moved, or a read that failed, drops the shortcut and reads everything fresh.
    const digestNow = await readShiftCloseInputsDigest(env, closedOn.digest).catch(() => null)
    if (digestNow === closedOn.digestValue) {
      for (const [key, value] of closedOn.memo) if (!key.startsWith(TIME_REVIEW_MEMO_PREFIX)) memo.set(key, value)
      if (options.timeReview) memo.set(`${TIME_REVIEW_MEMO_PREFIX}${shift.id}`, Promise.resolve(options.timeReview))
    } else closedOn = null
  }
  // Calls the answer may still make. A close that raced a write and could not recompute its figures has no stored row, so its drawer is computed and costs more: when the
  // invocation cannot pay for it, the shift is returned closed with the drawer and the figures PENDING (null, flagged) instead of reading into the refusal and failing a
  // close that has committed. The report is the shift's history read, and the Telegram report is its own send.
  const left = closedOn || options.closedOn !== undefined ? callsLeft(env) : null
  const drawerCost = closedOn ? CLOSE_STORED_DRAWER_CALLS : CLOSE_COMPUTED_DRAWER_CALLS
  const wantDrawer = left == null || left >= drawerCost
  const wantFigures = left == null || left >= drawerCost + CLOSE_FIGURES_CALLS
  const [drawer, figures] = await Promise.all([
    wantDrawer ? drawerFor(env, user, shift, { drift: true, closedOn }, memo) : Promise.resolve(noDrawer()),
    wantFigures ? figuresFor(env, user, shift, memo) : Promise.resolve(null),
  ])
  return { ...shift, ...drawer, figures, ...(wantFigures || !canManageShifts(user) ? {} : { figures_pending: true }) }
}

function currentResponse(user: SessionUser, shift: ShiftDbRow | undefined, policy: ShiftPolicy, exempt: boolean) {
  const presented = shift ? responseShift(user, shift) : null
  return { shift: presented, policy, exempt, needs_registration: !exempt && (!shift || !!shift.cancelled_at),
    is_open: !!shift && !shift.closed_at && !shift.cancelled_at, can_end: !!presented?.capabilities.can_close }
}

app.get('/policy', async (c) => c.json(await readShiftPolicy(getDb(c.env))))

app.get('/current', async (c) => {
  const user = c.get('user'); const denied = shiftPermissionError(c, user); if (denied) return denied
  const db = getDb(c.env); const requestedBranchId = branchIdFrom(c)
  const rawBranchId = c.req.query('branch_id') ?? c.req.header('X-Branch-Id')
  if (rawBranchId != null && String(rawBranchId).trim() !== '' && requestedBranchId == null) return c.json({ error: 'Invalid branch id.' }, 400)
  // N7: a RETIRED branch is answered, not refused -- a long-lived till tab
  // still pointed at it used to get a 400 it swallowed, and showed no prompt,
  // no End Shift and no reason. See retiredBranchFor.
  const branchState = requestedBranchId == null ? null : await readBranchState(db, requestedBranchId)
  if (requestedBranchId != null && !branchState) return c.json({ error: 'Branch not found.' }, 400)
  const retired = branchState && !branchState.is_active ? await retiredBranchFor(db, branchState) : null
  const policy = await readShiftPolicy(db)
  const exempt = policy.admin_exempt && isAdminControlUser(user)
  const shift = exempt ? undefined : retired ? await readOwnOpenOnBranch(db, user.id, retired.branch_id) : await readCurrent(db, policy, user.id, requestedBranchId)
  // The carry-over is a BANNER, not a report: no reconciliation and no figures
  // on it, for the same reason /current carries none (see figuresFor).
  //
  // Read for the exempt administrator too (see readPreviousOpen): `shift`,
  // needs_registration and everything else currentResponse answers are
  // unchanged for them -- none of that reads the carry-over -- but the one
  // account that may close a foreign shop-wide stale row can now see it.
  const carryOver = await readPreviousOpen(db, policy, user.id, requestedBranchId)
  // The CLOSE BOUND for that row, from the very query the close is validated
  // against: intervalError refuses a closing time later than the opening of
  // the next segment, and readAdjacentShift(..., 'next') is how it finds that
  // segment. The client used to guess the bound from today's opening, which is
  // wrong whenever another stale day sits in between -- the guess came back
  // 409. Null means nothing opened after this row, so any time up to now is
  // accepted. Reusing the one helper is what keeps the two from disagreeing.
  const closeBefore = carryOver ? await readAdjacentShift(db, carryOver, carryOver.opened_at, 'next') : null
  const body = currentResponse(user, shift, policy, exempt)
  // Admin comparison may include an open shift. Staff retain only registered
  // counts; no report calculation is needed to enter or close their drawer.
  // A closed current shift shows the drawer it closed on (N4); the drift is
  // left to the report reads -- this is a polled banner.
  const presented = body.shift ? { ...body.shift, ...(await drawerFor(c.env, user, body.shift, { drift: false })) } : null
  // On a retired branch nothing is registered (open needs an active branch),
  // the caller's own drawer still open there is `shift` so End Shift can close
  // it, and the till is told why and where to go instead.
  const offered = carryOver && !(retired && body.shift && carryOver.id === body.shift.id) ? carryOver : null
  return c.json({ ...body, shift: presented,
    ...(retired ? { needs_registration: false, code: 'branch_inactive', branch_inactive: retired } : { branch_inactive: null }),
    ...carryOverBody(user, offered, closeBefore, exempt) })
})

app.get('/', async (c) => {
  const user = c.get('user'); const denied = shiftPermissionError(c, user); if (denied) return denied
  const db = getDb(c.env); const branchId = branchIdFrom(c)
  const rawBranchId = c.req.query('branch_id') ?? c.req.header('X-Branch-Id')
  if (rawBranchId != null && String(rawBranchId).trim() !== '' && branchId == null) return c.json({ error: 'Invalid branch id.' }, 400)
  // A retired branch is still a valid HISTORY filter (N7, see BRANCH_ACTIVE_SQL).
  if (branchId != null && !(await branchExists(db, branchId))) return c.json({ error: 'Branch not found.' }, 400)
  if (c.req.query('forgotten') != null) {
    if (c.req.query('forgotten') !== '1') return c.json({ error: 'Invalid forgotten-shifts request.' }, 400)
    if (!holdsLateClose(user)) return c.json(SHIFT_LATE_NOT_PERMITTED, 403)
    const forgotten = await db.prepare(`SELECT ${SHIFT_COLUMNS}, ${NEXT_OPENING_SQL} AS next_opened_at FROM shift_sessions INDEXED BY idx_shift_sessions_open
      WHERE closed_at IS NULL AND cancelled_at IS NULL AND business_date < @today AND (@branchId IS NULL OR branch_id = @branchId)
      ORDER BY business_date DESC, opened_at DESC, id DESC LIMIT @limit`)
      .all<ShiftDbRow & { next_opened_at: string | null }>({ today: businessToday(Date.now()), branchId, limit: getPlanLimits(c.env).forgottenShiftListMax })
    // can_edit follows the amend rule (canSeeShift): only a foreign shop-wide row needs the policy, so the read is made only then.
    const policy = !canManageShifts(user) && forgotten.some((row) => row.user_id !== user.id && row.scope_mode === 'shop_wide') ? await readShiftPolicy(db) : undefined
    return c.json({ shifts: forgotten.map(({ next_opened_at: closeBefore, ...row }) => ({ ...responseShift(user, row, policy), close_before: closeBefore ?? null })), scope: 'forgotten' })
  }
  const rawUserId = c.req.query('user_id')
  const parsedUserId = rawUserId == null || rawUserId.trim() === '' ? null : Number(rawUserId)
  if (parsedUserId != null && (!Number.isInteger(parsedUserId) || parsedUserId <= 0)) return c.json({ error: 'Invalid user id.' }, 400)
  const requestedUserId = parsedUserId
  const from = c.req.query('from') || null
  const to = c.req.query('to') || null
  const validDate = (value: string | null) => {
    if (value == null) return true
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
    const date = new Date(`${value}T00:00:00.000Z`)
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  }
  if (!validDate(from) || !validDate(to) || (from != null && to != null && from > to)) {
    return c.json({ error: 'Invalid shift business date range.' }, 400)
  }
  let openingWindow: ReturnType<typeof parseContinuousReadWindow>
  try {
    openingWindow = parseContinuousReadWindow({ createdFrom: c.req.query('openedFrom'), createdTo: c.req.query('openedTo') })
  } catch (error) { return c.json({ error: (error as Error).message }, 400) }
  // ---- SEARCH BY CASHIER OR ID (owner, 23 Sep 2026) ----------------------
  //
  // "also make sure when entering shift, i can search the cashier, or id."
  // `q` matches a substring of the cashier name the row records or of the
  // shift ID, ignoring case for ASCII letters (SQLite LIKE). The caller's %, _
  // and \ are escaped, so they match themselves. The ID half takes the rows
  // whose ID matches plus every continuation after them: the list shows a
  // reopened shift as its last segment (see below), but the ID in its first
  // Telegram report is the first segment's. Part of `filters`, so it composes
  // with visibility, branch, user and dates, and the page count counts only
  // what it lets through.
  const q = (c.req.query('q') ?? '').trim()
  if (Array.from(q).length > 80) return c.json({ error: 'Shift search must be 80 characters or fewer.' }, 400)
  const search = q ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : null
  const limit = Math.min(200, Math.max(1, Number(c.req.query('limit')) || 50))
  const paged = c.req.query('page') != null || c.req.query('page_size') != null
  const page = Number(c.req.query('page') ?? 1)
  const pageSize = Number(c.req.query('page_size') ?? 20)
  if (paged && (!/^\d+$/.test(c.req.query('page') ?? '1') || !/^\d+$/.test(c.req.query('page_size') ?? '20') || !Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200 || !Number.isSafeInteger((page - 1) * pageSize))) {
    return c.json({ error: 'Invalid shift pagination.' }, 400)
  }
  const visibility = shiftVisibility(user, await readShiftPolicy(db))
  // ---- ONE ROW PER SHIFT RECORD (owner ruling, Sep 14 2026) --------------
  //
  // "each shift have record shown one row last row of each record". Reopening
  // a shift, and replacing a cancelled one, writes a CONTINUATION row
  // (migration 0123) rather than mutating the segment it continues, so the
  // same working shift used to list two, three or four times -- once per
  // segment -- with the older rows carrying superseded figures.
  //
  // A segment that has been continued is therefore not listed: the row that
  // remains is the LAST one of the lineage, which carries the current values,
  // and `parent_shift_id` on it leads to the rest of the chain (the detail
  // read returns every segment, and the float prints them in order).
  //
  // Filtered in SQL rather than after the read so `LIMIT` still counts rows
  // the caller will actually see; an open shift can never have a continuation
  // (only a closed or cancelled one can be continued), so the same clause is
  // safe on both halves.
  const filters = `${visibility.clause}
      AND NOT EXISTS (SELECT 1 FROM shift_sessions later WHERE later.parent_shift_id = shift_sessions.id)
      AND (@requestedUserId IS NULL OR user_id = @requestedUserId)
      AND (@branchId IS NULL OR branch_id = @branchId)
      AND (@from IS NULL OR business_date >= @from) AND (@to IS NULL OR business_date <= @to)
      ${openingWindow ? `AND ${continuousReadWindowSql('opened_at')}` : ''}
      AND (@search IS NULL OR ${searchableColumnSql('user_name', phoneSearchAccessOf(user))} LIKE @search ESCAPE '\\' OR shift_sessions.id IN (
        WITH RECURSIVE hit(id) AS (
          SELECT segment.id FROM shift_sessions segment WHERE segment.shift_code LIKE @search ESCAPE '\\'
          UNION SELECT later.id FROM shift_sessions later JOIN hit ON later.parent_shift_id = hit.id)
        SELECT id FROM hit))`
  const params = { ...visibility.params, ...openingWindow, requestedUserId, branchId, from, to, limit, search }
  if (paged) {
    // One statement gives count, clamping and page rows the same SQLite read
    // snapshot. The LEFT JOIN retains metadata even for an empty match set.
    const rows = await db.prepare(`WITH matched AS (
      SELECT id, business_date, opened_at,
        CASE WHEN closed_at IS NULL AND cancelled_at IS NULL THEN 0 ELSE 1 END AS open_order
      FROM shift_sessions WHERE ${filters}
    ), metadata AS (
      SELECT COUNT(*) AS total, MIN(@page, MAX(1, CAST((COUNT(*) + @pageSize - 1) / @pageSize AS INTEGER))) AS effective_page FROM matched
    ), page_ids AS (
      SELECT id FROM matched ORDER BY open_order, business_date DESC, opened_at DESC, id DESC
      LIMIT @pageSize OFFSET (SELECT (effective_page - 1) * @pageSize FROM metadata)
    ), page_rows AS (
      SELECT ${SHIFT_COLUMNS} FROM shift_sessions WHERE id IN (SELECT id FROM page_ids)
    )
    SELECT page_rows.*, metadata.total AS pagination_total, metadata.effective_page AS pagination_page
      FROM metadata LEFT JOIN page_rows ON 1 = 1
      ORDER BY CASE WHEN page_rows.closed_at IS NULL AND page_rows.cancelled_at IS NULL THEN 0 ELSE 1 END,
        page_rows.business_date DESC, page_rows.opened_at DESC, page_rows.id DESC
    `).all<ShiftDbRow & { pagination_total: number; pagination_page: number }>({ ...params, page, pageSize })
    const total = Number(rows[0].pagination_total)
    const effectivePage = Number(rows[0].pagination_page)
    // The close bound is attached here rather than in SQL: only the OPEN rows
    // of a page pay for it (closeBoundFor answers null on the rest without a
    // query), and it comes from the same helper the close is validated with.
    const shifts = await Promise.all(rows.filter((row) => row.id != null)
      .map(({ pagination_total: _total, pagination_page: _page, ...shift }) => presentShift(db, user, shift)))
    return c.json({ shifts, scope: visibility.scope,
      page: effectivePage, page_size: pageSize, total, has_more: effectivePage * pageSize < total })
  }
  const [openShifts, closedShifts] = await Promise.all([
    db.prepare(`SELECT ${SHIFT_COLUMNS} FROM shift_sessions WHERE ${filters} AND closed_at IS NULL AND cancelled_at IS NULL
      ORDER BY business_date DESC, opened_at DESC, id DESC`).all<ShiftDbRow>(params),
    db.prepare(`SELECT ${SHIFT_COLUMNS} FROM shift_sessions WHERE ${filters} AND (closed_at IS NOT NULL OR cancelled_at IS NOT NULL)
      ORDER BY business_date DESC, opened_at DESC, id DESC LIMIT @limit`).all<ShiftDbRow>(params),
  ])
  return c.json({ shifts: await Promise.all([...openShifts, ...closedShifts].map((shift) => presentShift(db, user, shift))), scope: visibility.scope })
})

/**
 * The opening level of Shift history (owner A122, 9 Dec 2026): one row per account that has a shift the caller may see, with whether it is
 * Open (an open shift of today), Left open (an open shift of an earlier day) or Closed, its last shift and how many shifts it has.
 * The same permission gate, visibility clause, branch rule and one-row-per-record rule as GET /api/shifts, so a row the list hides is neither
 * counted nor named here. One statement, whatever the number of people; "last" is the row the list shows first for that account.
 */
app.get('/people', async (c) => {
  const user = c.get('user'); const denied = shiftPermissionError(c, user); if (denied) return denied
  const db = getDb(c.env); const branchId = branchIdFrom(c)
  const rawBranchId = c.req.query('branch_id') ?? c.req.header('X-Branch-Id')
  if (rawBranchId != null && String(rawBranchId).trim() !== '' && branchId == null) return c.json({ error: 'Invalid branch id.' }, 400)
  if (branchId != null && !(await branchExists(db, branchId))) return c.json({ error: 'Branch not found.' }, 400)
  const visibility = shiftVisibility(user, await readShiftPolicy(db))
  // A viewer who may see only their own shifts has one person to see: the screen opens straight on their list, so no statement is run for them.
  if (visibility.scope === 'own') return c.json({ people: [], scope: 'own' as const, has_more: false })
  const limit = getPlanLimits(c.env).shiftPeopleListMax
  // One pass over the visible records: per account the count, the two open flags and a sort key whose maximum is the record the list shows
  // first (open before closed, then business date, opened time, id). The key ends in the id, zero-padded, which the join reads back.
  const rows = await db.prepare(`WITH people AS (
      SELECT user_id, COUNT(*) AS shift_count,
        MAX(CASE WHEN closed_at IS NULL AND cancelled_at IS NULL AND business_date < @today THEN 1 ELSE 0 END) AS has_left_open,
        MAX(CASE WHEN closed_at IS NULL AND cancelled_at IS NULL THEN 1 ELSE 0 END) AS has_open,
        MAX((CASE WHEN closed_at IS NULL AND cancelled_at IS NULL THEN '1' ELSE '0' END) || business_date || opened_at || char(1) || printf('%012d', id)) AS last_key
      FROM shift_sessions
      WHERE ${visibility.clause}
        AND NOT EXISTS (SELECT 1 FROM shift_sessions later WHERE later.parent_shift_id = shift_sessions.id)
        AND (@branchId IS NULL OR branch_id = @branchId)
      GROUP BY user_id
    ), listed AS (
      SELECT people.user_id,
        COALESCE(NULLIF(TRIM(account.username), ''), NULLIF(TRIM(account.name), ''), NULLIF(TRIM(last.user_name), '')) AS user_name,
        CASE WHEN people.has_left_open = 1 THEN 'left_open' WHEN people.has_open = 1 THEN 'open' ELSE 'closed' END AS status,
        people.shift_count, last.id AS last_id, last.business_date AS last_business_date, last.opened_at AS last_opened_at,
        last.closed_at AS last_closed_at, last.cancelled_at AS last_cancelled_at, last.branch_id AS last_branch_id,
        last.branch_name AS last_branch_name,
        CASE WHEN last.branch_id IS NULL OR EXISTS (SELECT 1 FROM branches active_branch
          WHERE active_branch.id = last.branch_id AND active_branch.is_active = 1) THEN 1 ELSE 0 END AS last_branch_active
      FROM people
      JOIN shift_sessions last ON last.id = CAST(SUBSTR(people.last_key, -12) AS INTEGER)
      LEFT JOIN users account ON account.id = people.user_id
    )
    SELECT * FROM listed
    ORDER BY CASE status WHEN 'left_open' THEN 0 WHEN 'open' THEN 1 ELSE 2 END,
      last_business_date DESC, last_opened_at DESC, user_name, user_id
    LIMIT @fetchLimit`).all<{
      user_id: number; user_name: string | null; status: 'open' | 'left_open' | 'closed'; shift_count: number
      last_id: number; last_business_date: string; last_opened_at: string; last_closed_at: string | null; last_cancelled_at: string | null
      last_branch_id: number | null; last_branch_name: string | null; last_branch_active: number
    }>({ ...visibility.params, branchId, today: businessToday(Date.now()), fetchLimit: limit + 1 })
  const people = rows.slice(0, limit).map((row) => ({
    user_id: row.user_id, user_name: row.user_name, status: row.status, shift_count: Number(row.shift_count),
    last: { id: row.last_id, business_date: row.last_business_date, opened_at: row.last_opened_at, closed_at: row.last_closed_at,
      cancelled_at: row.last_cancelled_at, branch_id: row.last_branch_id, branch_name: row.last_branch_name, branch_active: Number(row.last_branch_active) === 1 },
  }))
  return c.json({ people, scope: visibility.scope, has_more: rows.length > limit })
})

app.get('/:id/history', async (c) => {
  const user = c.get('user'); const denied = shiftPermissionError(c, user); if (denied) return denied
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'Invalid shift id.' }, 400)
  const db = getDb(c.env); const shift = await readShiftById(db, id)
  if (!shift) return c.json({ error: 'Shift not found.' }, 404)
  // 404, not 403: a caller who may not see this shift must not learn that it
  // exists, which id probing would otherwise reveal one status code at a time.
  const policy = await readShiftPolicy(db)
  if (!canSeeShiftToClose(user, policy, shift)) return c.json({ error: 'Shift not found.' }, 404)
  // can_edit is true only where the amend would be accepted: the amend follows canSeeShift, which this read (widened for a holder) does not.
  const exactEdit = <T extends { capabilities: ShiftCapabilities } & ShiftRow>(row: T): T => ({ ...row, capabilities: { ...row.capabilities, can_edit: row.capabilities.can_edit && canSeeShift(user, policy, row) } })
  // The whole RECORD, not the one segment. The list shows a reopened shift as
  // a single row, so its detail has to carry what that row stands for: every
  // segment oldest first, and every amendment of every segment on one
  // timeline. Each amendment names its own `shift_session_id`, so the float
  // can print them against the segment they corrected.
  const segments = await readLineage(db, shift)
  const ids = segments.map((segment) => segment.id)
  // sql-bound-params: bounded by construction -- readLineage returns at most
  // MAX_SHIFT_SEGMENTS (20) rows, so this placeholder list can never approach
  // D1's 100-parameter limit and needs no chunking.
  const idParams = Object.fromEntries(ids.map((value, index) => [`id${index}`, value]))
  const amendments = await db.prepare(`SELECT id, shift_session_id, actor_user_id, actor_name, reason,
    before_json, after_json, created_at FROM shift_session_amendments
    WHERE shift_session_id IN (${ids.map((_value, index) => `@id${index}`).join(',')})
    ORDER BY created_at ASC, id ASC`).all(idParams)
  const record = {
    shift: await reconciledShift(c.env, user, shift),
    segments: await Promise.all(segments.map((segment) => presentShift(db, user, segment))),
    amendments,
  }
  return c.json({ ...record, shift: exactEdit(record.shift), segments: record.segments.map(exactEdit) })
})

/**
 * The shift report is its own send (migration 0305, lib/telegram.ts scheduleTelegramShiftReport): the write records ONE row and
 * ONE queue message, and the queue consumer builds and posts the text in its own invocation. Off the response path, and it can
 * never turn a committed write into a failed request. Only when the table is not there yet (0305 not applied) does the report go
 * the way it always did, from this invocation. The clock reading and the actor names ride with the row so the text is the one
 * this route would have sent.
 */
function announceShiftReport(c: { env: Env; executionCtx: { waitUntil(promise: Promise<unknown>): void } }, shift: { id: number; revision: number } & Partial<ShiftReportSession>, action: ShiftReportAction, options?: ShiftReportOptions, config?: ReturnType<typeof loadTelegramConfig>): void {
  const nowMs = Date.now()
  // The row the write read back rides with the report (a bare id and revision, when the write could not read it, rides as nothing): the message is built from THAT row.
  const work = scheduleTelegramShiftReport(c.env, shift.id, shift.revision, action, nowMs, options, config, shift)
    .then((outcome) => (outcome === 'unavailable' ? sendTelegramShiftReport(c.env, shift.id, nowMs, options) : undefined))
  try { c.executionCtx.waitUntil(work) } catch { void work }
}

app.post('/open', async (c) => {
  const user = c.get('user'); const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const denied = shiftPermissionError(c, user); if (denied) return denied
  const addressedBranchId = bodyBranchId(body, branchIdFrom(c))
  if (body.branch_id != null && String(body.branch_id).trim() !== '' && addressedBranchId == null) return c.json({ error: 'Invalid branch id.' }, 400)
  const db = getDb(c.env)
  // A shift opened at a branch that has since been disabled opens at the active branch the operator confirmed.
  // An active branch answers from the one read it always had; only a branch that read refuses consults the
  // branch directory (so while every branch is active the open costs no extra query).
  let landing: BranchEffect | null = null
  let branchId = addressedBranchId
  let branch = await resolveBranch(db, branchId)
  if (addressedBranchId != null && !branch) {
    try { landing = await requestBranchEffect(db, addressedBranchId, () => branchRedirectTarget(c)) } catch (error) {
      const refusal = branchEffectRefusal(error)
      if (refusal) return c.json(refusal, 409)
      throw error
    }
    if (landing.redirected) { branchId = landing.effectBranchId; branch = await resolveBranch(db, branchId) }
  }
  if (branchId != null && !branch) return c.json({ error: 'Branch not found or inactive.' }, 400)
  const policy = await readShiftPolicy(db)
  if (policy.admin_exempt && isAdminControlUser(user)) return c.json({ error: 'This account is exempt from shifts.', exempt: true }, 403)
  const floatUsdParsed = countedMoney(body.opening_float_usd); const floatKhrParsed = countedMoney(body.opening_float_khr)
  if (!floatUsdParsed.ok || !floatKhrParsed.ok) return c.json({ error: 'Opening cash counts must be finite, non-negative numbers or blank.' }, 400)
  const floatUsd = floatUsdParsed.value; const floatKhr = floatKhrParsed.value
  const existing = await readCurrent(db, policy, user.id, branchId)
  if (existing && !existing.cancelled_at) return c.json({ ...currentResponse(user, existing, policy, false), already_registered: true }, 200)
  // Asked only of a float that is about to be written: a retried open answers already_registered as before.
  if (!rielCashAmountValid(floatKhr)) return c.json(RIEL_COUNT_REFUSAL, 400)
  if (existing?.cancelled_at) {
    const inheritedReason = `Replacement after cancellation: ${existing.cancel_reason || 'Cancelled by administrator'}`.slice(0, 500)
    const replacement = await writeContinuation(db, user, existing, { reason: inheritedReason, floatUsd, floatKhr,
      note: optionalText(body.opening_note), deviceName: c.req.header('X-Device-Name') || null,
      afterCancellation: true, auditAction: 'shift.open_after_cancel', ownStaleGuard: { userId: user.id, scopeMode: policy.scope_mode } })
    if (!replacement.changed || !replacement.shift) {
      const raced = await readCurrent(db, policy, user.id, branchId)
      if (raced && !raced.cancelled_at) return c.json({ ...currentResponse(user, raced, policy, false), already_registered: true }, 200)
      const blocked = await closePreviousShiftFirstRefusal(db, user, policy, branchId)
      if (blocked) return c.json(blocked, 409)
      return c.json({ error: 'Cancelled shift replacement changed concurrently. Reload and try again.' }, 409)
    }
    announceShiftReport(c, replacement.shift, 'open')
    return c.json({ ...currentResponse(user, replacement.shift, policy, false),
      already_registered: false, replaced_cancelled_shift_id: existing.id }, 201)
  }
  const nowIso = new Date().toISOString(); const userName = displayName(user)
  const row = { shiftCode: await nextShiftCode(db, nowIso, userName, user.id), scopeMode: policy.scope_mode, userId: user.id,
    userName, branchId, branchName: branch?.name ?? null, openedAt: nowIso,
    floatUsd, floatKhr, storedFloatUsd: floatUsd ?? 0, storedFloatKhr: floatKhr ?? 0,
    floatUsdRegistered: floatUsd == null ? 0 : 1, floatKhrRegistered: floatKhr == null ? 0 : 1,
    note: optionalText(body.opening_note), deviceName: c.req.header('X-Device-Name') || null }
  let blockedByEarlierDay = false
  try {
    const results = await db.batch([
      // The opener of an earlier day's still-open shift registers nothing today (owner A96/A97): the clause makes the INSERT write no row,
      // so the refusal below costs no write, no audit row and no extra call on the ordinary open.
      { sql: `INSERT INTO shift_sessions (shift_code, scope_mode, user_id, user_name, branch_id,
      branch_name, business_date, opened_at, opening_float_usd, opening_float_khr,
      opening_float_usd_registered, opening_float_khr_registered, opening_note, opened_device_name)
      SELECT @shiftCode,@scopeMode,@userId,@userName,@branchId,@branchName,date(@openedAt,'${BUSINESS_TZ_FORWARD}'),
      @openedAt,@storedFloatUsd,@storedFloatKhr,@floatUsdRegistered,@floatKhrRegistered,@note,@deviceName
      WHERE @userId IS NOT NULL AND NOT EXISTS (${ownOpenEarlierDaySql('@userId', '@scopeMode', '@openedAt')})`, params: row },
      { sql: openAuditSql(), params: { actorId: user.id, actorName: row.userName, shiftCode: row.shiftCode,
        details: JSON.stringify({ shift_code: row.shiftCode, scope_mode: row.scopeMode, branch_id: row.branchId,
          opening_float_usd: row.floatUsd, opening_float_khr: row.floatKhr,
          ...(landing?.redirected ? { addressed_branch_id: landing.addressedBranchId, addressed_branch_name: landing.addressedName } : {}) }), oldValue: null,
        newValue: JSON.stringify({ shift_code: row.shiftCode, opened_at: row.openedAt,
          opening_float_usd: row.floatUsd, opening_float_khr: row.floatKhr }), deviceName: row.deviceName } },
      // N7: the branch must STILL be active when the row commits. The read
      // above can race a retirement (the cutover only checks that no shift is
      // open at its own commit), and a drawer opened on a branch that retired
      // a moment earlier is exactly the trap this lane removes.
      // A confirmed redirect is re-proved first, so a landing branch switched off meanwhile answers with the redirect
      // question (the active branches left to choose from), not the generic inactive refusal.
      ...(landing?.redirected ? [branchRedirectGuard(landing)] : []),
      { sql: OPEN_BRANCH_ACTIVE_GUARD_SQL, params: { branchId: row.branchId } },
    ])
    blockedByEarlierDay = !(batchChanges(results[0]) > 0)
  } catch (error) {
    if (landing?.redirected && isBranchRedirectGuardError(error)) return c.json(await branchRedirectGuardRefusal(db, landing.addressedBranchId, () => branchRedirectTarget(c)), 409)
    if (isOpenBranchInactiveError(error)) return c.json({ error: 'Branch not found or inactive.', code: 'shift_branch_inactive' }, 400)
    const raced = await readCurrent(db, policy, user.id, branchId)
    if (raced) return c.json({ ...currentResponse(user, raced, policy, false), already_registered: true }, 200)
    throw error
  }
  if (blockedByEarlierDay) {
    const blocked = await closePreviousShiftFirstRefusal(db, user, policy, branchId)
    return blocked ? c.json(blocked, 409) : c.json({ error: 'Shift registration changed concurrently. Reload and try again.' }, 409)
  }
  const shift = await readCurrent(db, policy, user.id, branchId)
  if (!shift) return c.json({ error: 'Shift registration could not be read back.' }, 500)
  announceShiftReport(c, shift, 'open')
  // An employee who registers today while an earlier day's drawer is still open leaves it behind the new segment:
  // closing it now overlaps today's, so only an administrator can end it. Said once per drawer, here, when it becomes
  // true: a drawer that an earlier registration already left behind was said at that registration.
  if (!canManageShifts(user)) {
    try {
      for (const stale of await readStaleDrawersToAlert(db, policy, user.id, branchId, shift.id)) {
        const alert = sendTelegramStaleShiftAlert(c.env, stale.id)
        try { c.executionCtx.waitUntil(alert) } catch { void alert }
      }
    } catch (error) { console.error('[shifts] the stale-drawer alert could not be raised', error) }
  }
  return c.json({ ...currentResponse(user, shift, policy, false), already_registered: false }, 201)
})

async function writeClose(db: D1Compat, user: SessionUser, row: ShiftDbRow, input: {
  closedAt: string; recordedAt: string; countedUsd: number | null; countedKhr: number | null
  additionalUsd: number; additionalKhr: number
  note: string | null; deviceName: string | null; reason: string
  request?: ReturnType<typeof mutationRequest>
  /** closeFiguresFor's figures and input digest, or null when they could not be computed. */
  figures: CloseFigures | null
  /** The time review this close stands on (closeTimeReview), journaled with it. */
  timeReview: ShiftTimeReview[]
}): Promise<{ changed: boolean; shift: ShiftDbRow | undefined; figures: CloseFigures | null }> {
  const shift = storedShift(row)
  const after = { ...shift, closed_at: input.closedAt, closing_counted_usd: input.countedUsd,
    closing_counted_khr: input.countedKhr, additional_cash_usd: input.additionalUsd, additional_cash_khr: input.additionalKhr,
    closing_note: input.note, closed_by_user_id: user.id,
    closed_by_user_name: displayName(user), revision: shift.revision + 1 }
  const actorName = displayName(user)
  const results = await db.batch([
    { sql: `UPDATE shift_sessions SET closed_at=@closedAt, closing_counted_usd=@countedUsd,
        closing_counted_khr=@countedKhr, additional_cash_usd=@additionalUsd, additional_cash_khr=@additionalKhr,
        closing_note=@note, closed_device_name=@deviceName,
        closed_by_user_id=@closerId, closed_by_user_name=@closerName, revision=revision+1, updated_at=@recordedAt
        WHERE id=@id AND revision=@revision AND closed_at IS NULL`,
      params: { id: shift.id, revision: shift.revision, closedAt: input.closedAt, countedUsd: input.countedUsd,
        countedKhr: input.countedKhr, additionalUsd: input.additionalUsd, additionalKhr: input.additionalKhr,
        note: input.note, deviceName: input.deviceName,
        closerId: user.id, closerName: actorName, recordedAt: input.recordedAt } },
    { sql: `INSERT INTO shift_session_amendments (shift_session_id,actor_user_id,actor_name,reason,before_json,after_json,created_at)
        SELECT @id,@actorId,@actorName,@reason,@beforeJson,@afterJson,@createdAt FROM shift_sessions
        WHERE changes()=1 AND id=@id AND revision=@newRevision`,
      params: { id: shift.id, actorId: user.id, actorName, reason: input.reason, beforeJson: JSON.stringify(shift),
        afterJson: JSON.stringify({ ...after, time_review: input.timeReview }), createdAt: input.recordedAt, newRevision: after.revision } },
    { sql: transitionAuditSql(), params: { actorId: user.id, actorName, action: 'shift.close', shiftId: shift.id,
        details: JSON.stringify({ reason: input.reason, revision: after.revision, request: input.request }), oldValue: JSON.stringify(shift),
        newValue: JSON.stringify(after), deviceName: input.deviceName } },
    // N4: the drawer this close was made on, in the same batch, so a committed
    // close always carries the figures it computed. Guarded by the row's new
    // state rather than changes(), which the two inserts above already chain:
    // a close that lost its revision race writes nothing here.
    ...(input.figures == null ? [] : [{ sql: `INSERT INTO shift_close_figures (shift_session_id, closed_at, figures_json, created_at)
        SELECT id, closed_at, @figuresJson, @createdAt FROM shift_sessions
        WHERE id=@id AND revision=@newRevision AND closed_at=@closedAt AND closed_by_user_id=@closerId
          AND NOT EXISTS (SELECT 1 FROM shift_close_figures WHERE shift_session_id=@id)`,
      params: { id: shift.id, newRevision: after.revision, closedAt: input.closedAt, closerId: user.id,
        figuresJson: input.figures.json, createdAt: input.recordedAt } },
      // ...and the inputs those figures were computed from are still the
      // inputs now. A write that landed in between aborts the whole batch
      // (close included); closeWithFigures recomputes and retries. Evaluated
      // only when this close won, so a lost race still answers its 409.
      { sql: `SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM shift_sessions WHERE id=@closeGuardId AND revision=@closeGuardRevision
            AND closed_at=@closeGuardClosedAt AND closed_by_user_id=@closeGuardCloserId)
          OR (${input.figures.digest.expr}) = @closeInputsDigest
        THEN 1 ELSE json_extract('[1]', '$[shift_close_inputs_changed]') END`,
        params: { ...input.figures.digest.params, closeGuardId: shift.id, closeGuardRevision: after.revision,
          closeGuardClosedAt: input.closedAt, closeGuardCloserId: user.id, closeInputsDigest: input.figures.digestValue } }]),
  ])
  const changed = batchChanges(results[0]) > 0
  // figures: what the batch committed on (null when the close committed without stored figures), so the response can tell, with one digest read, that nothing moved since.
  return { changed, shift: await readShiftById(db, shift.id), figures: input.figures }
}
/**
 * The close, with the figures it is made on (N4). The figures are computed
 * in JS, so they are re-verified at commit (writeClose's inputs guard): a
 * write that lands between the read and the commit aborts the batch and the
 * figures are recomputed -- at most CLOSE_FIGURE_ATTEMPTS times. If the inputs
 * keep moving, the close still commits, without stored figures, and that shift
 * reads "computed": ending a drawer is never refused for the report's sake
 * (owner: no trapping flows), and the label says the figures were not frozen.
 */
const CLOSE_FIGURE_ATTEMPTS = 3
/**
 * The D1 calls this Worker invocation has used and may use (lib/requestMetrics.ts counts every call the request and its waitUntil work make, the plan says how many
 * an invocation has). Null where nothing counts them -- a test world without the metrics hook -- and then nothing here ever holds back.
 */
function invocationCalls(env: Env): { used: number; limit: number } | null {
  try {
    const hook = (globalThis as unknown as Record<symbol, { scope?(): unknown } | undefined>)[Symbol.for('business-os.request-metrics.v1')]
    const used = (hook?.scope?.() as { invocation?: { attemptedCalls?: unknown } } | undefined)?.invocation?.attemptedCalls
    return typeof used === 'number' && Number.isFinite(used) ? { used, limit: getPlanLimits(env).d1QueriesPerInvocation } : null
  } catch { return null }
}
// What the close's own answer costs AFTER the commit, in D1 calls, measured on the real Worker (scripts/test-shift-close-real-worker-ceiling-native.cjs prints them):
// the stored drawer is one digest read; the computed drawer (no stored figures) is the cash config, the sale tenders, the expenses, the refunds, the courier payouts and
// the time review; the report figures are the removals, the delivery fees, the switch read and the two-pass sales snapshot; the background work (the report and the overview
// recorded in waitUntil) is the Telegram settings and two inserts, partly spent by the time the answer is built. One call stays unspent.
const CLOSE_STORED_DRAWER_CALLS = 1
const CLOSE_COMPUTED_DRAWER_CALLS = 9
const CLOSE_FIGURES_CALLS = 16
const CLOSE_BACKGROUND_CALLS = 3
const CLOSE_SPARE_CALLS = 1
/** The calls an invocation may still make for the answer, or null when they are not counted. */
function callsLeft(env: Env): number | null {
  const calls = invocationCalls(env)
  return calls ? calls.limit - calls.used - CLOSE_BACKGROUND_CALLS - CLOSE_SPARE_CALLS : null
}
async function closeWithFigures(env: Env, db: D1Compat, user: SessionUser, row: ShiftDbRow, closing: ShiftRow,
  input: Omit<Parameters<typeof writeClose>[3], 'figures'>, reviewMemo?: ShiftReadMemo) {
  const { timeReview, ...closeInput } = input
  const extraReviewCodes = timeReview.map((entry) => entry.code)
  // What the last aborted attempt cost (its figures and its batch). A recompute is attempted only if its own cost and the stored drawer that follows still fit the invocation's calls (the report figures are not reserved: if they no longer fit, the answer says figures_pending):
  // on Free a close that raced a write would otherwise spend its way into call 51 and lose the response reads. The close itself always commits -- without stored figures,
  // like a pre-0237 close, which the label says -- and never for the report's sake is the drawer refused (owner: no trapping flows).
  let lastAttemptCalls = 0
  for (let attempt = 0; attempt < CLOSE_FIGURE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      const left = callsLeft(env)
      if (left != null && left < lastAttemptCalls + CLOSE_STORED_DRAWER_CALLS) break
    }
    const started = invocationCalls(env)?.used
    const figures = await closeFiguresFor(env, closing, extraReviewCodes, reviewMemo)
    try { return { ...await writeClose(db, user, row, { ...closeInput, timeReview, figures }), timeReview } } catch (error) {
      if (!figures || !isCloseInputsChangedError(error)) throw error
      const now = invocationCalls(env)?.used
      lastAttemptCalls = started != null && now != null ? now - started : 0
    }
  }
  return { ...await writeClose(db, user, row, { ...closeInput, timeReview, figures: null }), timeReview }
}

/**
 * T10: the Reports overview, one minute after a close that WROTE. Called from
 * the two close routes after their changed-row check (so a close that lost
 * its revision race schedules nothing), and from an amendment only when it
 * closes a shift that was open. Off the response path, and it
 * can never turn a committed close into a failed request -- not even when
 * the scheduler itself is unavailable. The one-send guarantee and the Free /
 * Paid mechanics live in lib/telegram.ts beside scheduleTelegramShiftOverview.
 */
function scheduleOverviewAfterClose(c: { env: Env; executionCtx: { waitUntil(promise: Promise<unknown>): void } }, shift: { id: number; revision: number; closed_at: string | null; cancelled_at: string | null }, config?: ReturnType<typeof loadTelegramConfig>): void {
  try {
    // The row is the one the write just read back: no second read of it, and the report scheduler's settings read is shared.
    const scheduled = scheduleTelegramShiftOverview(c.env, shift.id, Date.now(), { known: shift, config })
    try { c.executionCtx.waitUntil(scheduled) } catch { void scheduled }
  } catch (error) {
    console.error('[shifts] Reports overview could not be scheduled', error)
  }
}

app.post('/close', async (c) => {
  const user = c.get('user'); const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const denied = shiftPermissionError(c, user); if (denied) return denied
  const branchId = bodyBranchId(body, branchIdFrom(c))
  if (body.branch_id != null && String(body.branch_id).trim() !== '' && branchId == null) return c.json({ error: 'Invalid branch id.' }, 400)
  const db = getDb(c.env)
  // Ending a drawer never requires its branch to still trade (N7): a till
  // whose branch was retired mid-shift must still be able to close.
  if (branchId != null && !(await branchExists(db, branchId))) return c.json({ error: 'Branch not found.' }, 400)
  const pre = c.get('shiftPre')
  const shift = pre?.shift ?? await readShiftById(db, Number(body.shift_id))
  if (!shift) return c.json({ error: 'Shift not found.' }, 404)
  if (!canSeeShiftToClose(user, pre?.policy ?? await readShiftPolicy(db), shift)) return c.json({ error: 'Shift not found.' }, 404)
  if (body.branch_id != null && shift.branch_id !== branchId) return c.json({ error: 'Shift branch does not match the requested branch.' }, 400)
  if (shift.cancelled_at) return c.json({ error: 'This shift was cancelled. Register a replacement opening first.' }, 409)
  if (!canCloseShift(user, shift, Date.now())) return c.json(isOpenOnEarlierDay(shift, Date.now()) ? SHIFT_LATE_NOT_PERMITTED : { error: 'Only the shift owner or an administrator can close this shift.' }, 403)
  if (shift.revision !== Number(body.expected_revision) || shift.closed_at) return c.json({ error: 'Shift changed concurrently. Reload and try again.' }, 409)
  // An earlier-day shift is ended with a reason and a time on its own day: only POST /:id/close takes them.
  if (isOpenOnEarlierDay(shift, Date.now())) return c.json(SHIFT_LATE_NEEDS_REASON, 409)
  // Blank is "not counted", not a refusal -- see countedMoney.
  const countedUsd = countedMoney(body.closing_counted_usd); const countedKhr = countedMoney(body.closing_counted_khr)
  if (!countedUsd.ok || !countedKhr.ok) return c.json({ error: 'Closing counts must be 0 or more, or left blank.' }, 400)
  const additionalUsd = additionalMoney(body.additional_cash_usd); const additionalKhr = additionalMoney(body.additional_cash_khr)
  if (!additionalUsd.ok || !additionalKhr.ok) return c.json({ error: 'Added cash must be 0 or more, or left blank.' }, 400)
  const nowIso = new Date().toISOString()
  const timing = await closeTimeVerdict(c.env, user, shift, Date.parse(nowIso), Date.parse(nowIso))
  if (timing.refusal) return c.json(timing.refusal, 409)
  const closedAt = new Date(timing.closedAtMs).toISOString()
  const seenEarlier: { previous: ShiftDbRow | null } = { previous: null }
  const overlap = await intervalError(db, storedShift(shift), shift.opened_at, closedAt, undefined, seenEarlier)
  if (overlap) return c.json(overlapRefusal(overlap, user, seenEarlier.previous), 409)
  // Asked last, of counts about to be written: a retried or refused close answers as it did before the rule.
  if (!rielCashAmountValid(countedKhr.value) || !rielCashAmountValid(additionalKhr.value)) return c.json(RIEL_COUNT_REFUSAL, 400)
  const closing = { ...storedShift(shift), closed_at: closedAt,
    closing_counted_usd: countedUsd.value, closing_counted_khr: countedKhr.value,
    additional_cash_usd: additionalUsd.value, additional_cash_khr: additionalKhr.value }
  const reviewMemo: ShiftReadMemo = new Map() // the standing time review, read once for the journal and handed to the figures attempt
  const result = await closeWithFigures(c.env, db, user, shift, closing, { closedAt, recordedAt: nowIso,
    countedUsd: countedUsd.value, countedKhr: countedKhr.value,
    additionalUsd: additionalUsd.value, additionalKhr: additionalKhr.value,
    note: optionalText(body.closing_note), deviceName: c.req.header('X-Device-Name') || null, reason: 'Manual shift close', request: mutationRequest(body, shift.id),
    timeReview: await closeTimeReview(c.env, shift, timing, reviewerName(user), reviewMemo) }, reviewMemo)
  if (result.changed) {
    // The report names the closer when it is not the cashier (an administrator closing a till):
    // the stored closer's name and account id, which the close just wrote.
    const telegramConfig = loadTelegramConfig(c.env)
    announceShiftReport(c, result.shift ?? { id: shift.id, revision: shift.revision + 1 }, 'close', { closedBy: result.shift?.closed_by_user_name ?? displayName(user), closedById: result.shift?.closed_by_user_id ?? user.id }, telegramConfig)
    if (result.shift) scheduleOverviewAfterClose(c, result.shift, telegramConfig)
    else scheduleOverviewAfterClose(c, { id: shift.id, revision: shift.revision + 1, closed_at: closedAt, cancelled_at: null }, telegramConfig)
    return c.json({ shift: result.shift ? await reconciledShift(c.env, user, result.shift, { closedOn: result.figures, timeReview: result.timeReview }) : null, already_closed: false, is_open: false }, 200)
  }
  return c.json({ error: 'Shift changed concurrently. Reload and try again.' }, 409)
})

app.post('/:id/close', async (c) => {
  const user = c.get('user'); const denied = shiftPermissionError(c, user); if (denied) return denied
  const id = Number(c.req.param('id')); if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'Invalid shift id.' }, 400)
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const expectedRevision = Number(body.expected_revision)
  if (body.expected_revision == null || !Number.isInteger(expectedRevision) || expectedRevision < 0) return c.json({ error: 'A valid expected revision is required.' }, 400)
  const now = Date.now()
  // Absent closed_at is the live POS close: the server stamps the moment. Only an administrator chooses a time; an
  // employee's request carries none the Worker would honour, so a closed_at they send is ignored and the close is now.
  const chosenClosedAt = canManageShifts(user) ? body.closed_at : undefined
  const parsedClosedAt = chosenClosedAt == null || chosenClosedAt === '' ? new Date(now)
    : typeof chosenClosedAt === 'string' ? new Date(chosenClosedAt) : new Date(Number.NaN)
  if (Number.isNaN(parsedClosedAt.getTime())) return c.json({ error: 'A valid closing time is required.' }, 400)
  const requestedMs = withinServerClock(parsedClosedAt.getTime(), now)
  if (requestedMs == null) return c.json({ error: 'Closing time cannot be in the future.' }, 400)
  const countedUsd = countedMoney(body.closing_counted_usd); const countedKhr = countedMoney(body.closing_counted_khr)
  if (!countedUsd.ok || !countedKhr.ok) return c.json({ error: 'Closing counts must be 0 or more, or left blank.' }, 400)
  const additionalUsd = additionalMoney(body.additional_cash_usd); const additionalKhr = additionalMoney(body.additional_cash_khr)
  if (!additionalUsd.ok || !additionalKhr.ok) return c.json({ error: 'Added cash must be 0 or more, or left blank.' }, 400)
  const db = getDb(c.env); const pre = c.get('shiftPre'); const shift = pre?.shift ?? await readShiftById(db, id)
  if (!shift) return c.json({ error: 'Shift not found.' }, 404)
  if (!canSeeShiftToClose(user, pre?.policy ?? await readShiftPolicy(db), shift)) return c.json({ error: 'Shift not found.' }, 404)
  // No branch-activity check: closing is allowed on a retired branch (N7).
  if (!canCloseShift(user, shift, now)) return c.json(isOpenOnEarlierDay(shift, now) ? SHIFT_LATE_NOT_PERMITTED : { error: 'Only the shift owner or an administrator can close this shift.' }, 403)
  if (shift.cancelled_at) return c.json({ error: 'A cancelled shift cannot be closed.' }, 409)
  if (shift.closed_at) return c.json({ error: 'Shift is already closed.' }, 409)
  if (expectedRevision !== shift.revision) return c.json({ error: 'Shift changed concurrently. Reload and try again.' }, 409)
  // A shift left open on an earlier day is closed late (lib/shiftLateClose): everyone gives a reason, the time is on that day (default 23:59:59),
  // and the day's last money record may not be after it. A same-day close takes none of this path.
  const late = isOpenOnEarlierDay(shift, now)
  const bounds = late ? lateCloseBounds(shift.business_date, BUSINESS_UTC_OFFSET_MINUTES) : null
  const reason = late ? lateReason(body.reason) : null
  if (late && !reason) return c.json(SHIFT_LATE_REASON_REQUIRED, 400)
  let chosenMs = requestedMs
  if (late && bounds) {
    const sent = body.closed_at
    const parsedLate = sent == null || sent === '' ? new Date(bounds.lastSecondMs) : typeof sent === 'string' ? new Date(sent) : new Date(Number.NaN)
    if (Number.isNaN(parsedLate.getTime())) return c.json({ error: 'A valid closing time is required.' }, 400)
    chosenMs = parsedLate.getTime()
    if (chosenMs > bounds.lastSecondMs) return c.json(SHIFT_LATE_OUTSIDE_DAY, 409)
  }
  if (chosenMs < utcMs(shift.opened_at)) return c.json({ error: 'Closing time cannot be before opening time.' }, 400)
  let lateNext: ShiftDbRow | null | undefined
  let lateWindow: LateCloseWindow | undefined
  if (late && bounds) {
    lateNext = await readAdjacentShift(db, storedShift(shift), shift.opened_at, 'next')
    // Today's drawer is already open: the earlier one is closed without a count (the screen hides the field).
    if (lateNext && (countedUsd.value != null || countedKhr.value != null)) return c.json(SHIFT_LATE_NOT_COUNTED, 400)
    lateWindow = { until: new Date(Math.min(lateNext ? utcMs(lateNext.opened_at) : Number.POSITIVE_INFINITY, bounds.endExclusiveMs)).toISOString() }
  }
  const timing = await closeTimeVerdict(c.env, user, shift, chosenMs, now, lateWindow)
  if (timing.refusal) return c.json(timing.refusal, 409)
  if (late && bounds && timing.closedAtMs > bounds.lastSecondMs) return c.json(SHIFT_LATE_OUTSIDE_DAY, 409)
  const closedAt = new Date(timing.closedAtMs).toISOString()
  const seenEarlier: { previous: ShiftDbRow | null } = { previous: null }
  const overlap = await intervalError(db, storedShift(shift), shift.opened_at, closedAt, late ? { next: lateNext ?? null } : undefined, seenEarlier)
  if (overlap) return c.json(overlapRefusal(overlap, user, seenEarlier.previous), 409)
  if (!rielCashAmountValid(countedKhr.value) || !rielCashAmountValid(additionalKhr.value)) return c.json(RIEL_COUNT_REFUSAL, 400)
  const closing = { ...storedShift(shift), closed_at: closedAt,
    closing_counted_usd: countedUsd.value, closing_counted_khr: countedKhr.value,
    additional_cash_usd: additionalUsd.value, additional_cash_khr: additionalKhr.value }
  const reviewMemo: ShiftReadMemo = new Map() // the standing time review, read once for the journal and handed to the figures attempt
  const result = await closeWithFigures(c.env, db, user, shift, closing, { closedAt, recordedAt: new Date().toISOString(),
    countedUsd: countedUsd.value, countedKhr: countedKhr.value,
    additionalUsd: additionalUsd.value, additionalKhr: additionalKhr.value,
    note: optionalText(body.closing_note), deviceName: c.req.header('X-Device-Name') || null, reason: reason ? lateAmendmentReason(reason) : 'Historic manual close', request: mutationRequest(body, id),
    timeReview: await closeTimeReview(c.env, shift, timing, reviewerName(user), reviewMemo, reason ?? undefined) }, reviewMemo)
  if (!result.changed || !result.shift) return c.json({ error: 'Shift changed concurrently. Reload and try again.' }, 409)
  const telegramConfig = loadTelegramConfig(c.env)
  announceShiftReport(c, result.shift, 'close', { closedBy: result.shift.closed_by_user_name ?? displayName(user), closedById: result.shift.closed_by_user_id ?? user.id }, telegramConfig)
  scheduleOverviewAfterClose(c, result.shift, telegramConfig)
  return c.json({ shift: await reconciledShift(c.env, user, result.shift, { closedOn: result.figures, timeReview: result.timeReview }), already_closed: false, is_open: false }, 200)
})

app.post('/:id/cancel', async (c) => {
  const user = c.get('user'); const denied = shiftPermissionError(c, user); if (denied) return denied
  if (!canManageShifts(user)) return c.json({ error: 'Administrator permission is required to cancel a shift.' }, 403)
  const id = Number(c.req.param('id')); if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'Invalid shift id.' }, 400)
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const expectedRevision = Number(body.expected_revision); const reason = requiredReason(body.reason)
  if (body.expected_revision == null || !Number.isInteger(expectedRevision) || expectedRevision < 0) return c.json({ error: 'A valid expected revision is required.' }, 400)
  if (!reason) return c.json({ error: 'A cancellation reason of 500 characters or fewer is required.' }, 400)
  const db = getDb(c.env); const before = await readShiftById(db, id)
  if (!before) return c.json({ error: 'Shift not found.' }, 404)
  // No branch-activity check: cancelling is allowed on a retired branch (N7).
  if (before.cancelled_at) return c.json({ error: 'Shift is already cancelled.' }, 409)
  if (before.has_reopened_child) return c.json({ error: 'Only the latest shift segment can be cancelled.' }, 409)
  if (before.revision !== expectedRevision) return c.json({ error: 'Shift changed concurrently. Reload and try again.' }, 409)
  const nowIso = new Date().toISOString(); const actorName = displayName(user); const beforeStored = storedShift(before)
  const after = { ...beforeStored, cancelled_at: nowIso, cancelled_by_user_id: user.id,
    cancelled_by_user_name: actorName, cancel_reason: reason, revision: before.revision + 1 }
  const results = await db.batch([
    { sql: `UPDATE shift_sessions SET cancelled_at=@cancelledAt,cancelled_by_user_id=@actorId,
        cancelled_by_user_name=@actorName,cancel_reason=@reason,revision=revision+1,updated_at=@cancelledAt
      WHERE id=@id AND revision=@revision AND cancelled_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM shift_sessions child WHERE child.parent_shift_id=shift_sessions.id)`,
      params: { id, revision: before.revision, cancelledAt: nowIso, actorId: user.id, actorName, reason } },
    { sql: `INSERT INTO shift_session_amendments (shift_session_id,actor_user_id,actor_name,reason,before_json,after_json,created_at)
      SELECT @id,@actorId,@actorName,@reason,@beforeJson,@afterJson,@createdAt FROM shift_sessions
      WHERE changes()=1 AND id=@id AND revision=@newRevision`,
      params: { id, actorId: user.id, actorName, reason, beforeJson: JSON.stringify(beforeStored),
        afterJson: JSON.stringify(after), createdAt: nowIso, newRevision: after.revision } },
    { sql: transitionAuditSql(), params: { actorId: user.id, actorName, action: 'shift.cancel', shiftId: id,
      details: JSON.stringify({ reason, revision: after.revision, request: mutationRequest(body, id) }), oldValue: JSON.stringify(beforeStored),
      newValue: JSON.stringify(after), deviceName: c.req.header('X-Device-Name') || null } },
  ])
  if (!(batchChanges(results[0]) > 0)) return c.json({ error: 'Shift changed concurrently. Reload and try again.' }, 409)
  const cancelled = await readShiftById(db, id)
  if (!cancelled) return c.json({ error: 'Cancelled shift could not be read back.' }, 500)
  announceShiftReport(c, cancelled, 'cancel')
  return c.json({ shift: await presentShift(db, user, cancelled), cancelled: true }, 200)
})

app.post('/:id/reopen', async (c) => {
  const user = c.get('user'); const denied = shiftPermissionError(c, user); if (denied) return denied
  const id = Number(c.req.param('id')); if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'Invalid shift id.' }, 400)
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const expectedRevision = Number(body.expected_revision); const reason = requiredReason(body.reason)
  if (body.expected_revision == null || !Number.isInteger(expectedRevision) || expectedRevision < 0) return c.json({ error: 'A valid expected revision is required.' }, 400)
  if (!reason) return c.json({ error: 'A reopen reason is required.' }, 400)
  if (!countedMoney(body.opening_float_usd).ok || !countedMoney(body.opening_float_khr).ok) return c.json({ error: 'Opening cash counts must be finite, non-negative numbers or blank.' }, 400)
  const db = getDb(c.env); const parent = await readShiftById(db, id)
  if (!parent) return c.json({ error: 'Shift not found.' }, 404)
  if (!canSeeShift(user, await readShiftPolicy(db), parent)) return c.json({ error: 'Shift not found.' }, 404)
  if (!canMutateShift(user, parent)) return c.json({ error: 'Only the shift owner or an administrator can reopen this shift.' }, 403)
  // A reopen opens a new drawer segment on the parent's branch -- the same
  // thing POST /open refuses on a retired branch.
  if (Number(parent.branch_active) === 0) return c.json(inactiveBranchRefusal(parent), 409)
  if (parent.cancelled_at) return c.json({ error: 'A cancelled shift cannot be reopened.' }, 409)
  if (!parent.closed_at) return c.json({ error: 'Only a closed shift can be reopened.' }, 409)
  if (parent.revision !== expectedRevision) return c.json({ error: 'Shift changed concurrently. Reload and try again.' }, 409)
  if (parent.business_date !== businessDateFor(new Date().toISOString())) return c.json({ error: 'Only a shift closed today can be reopened.' }, 409)
  if (parent.has_reopened_child) return c.json({ error: 'This shift segment was already reopened.' }, 409)
  // The reopened segment is the same physical drawer, so it opens with the cash counted when the parent closed. A
  // float typed by the client is only validated, never used: a fresh count at reopen already holds the cash of every sale rung in
  // between, and the segment's window would add that cash a second time.
  if (parent.closing_counted_usd == null && parent.closing_counted_khr == null) {
    return c.json({ error: 'Count the cash when closing a shift before it can be reopened.', code: 'shift_reopen_needs_count' }, 409)
  }
  const floatUsd = parent.closing_counted_usd == null ? null : Number(parent.closing_counted_usd)
  const floatKhr = parent.closing_counted_khr == null ? null : Number(parent.closing_counted_khr)
  // The reopened segment opens where the closed one ended, not at the moment of the press: a sale rung in between
  // belongs to this drawer, not to no drawer at all.
  const reopenedAt = new Date(utcMs(parent.closed_at)).toISOString()
  const overlap = await intervalError(db, storedShift(parent), reopenedAt, null)
  if (overlap) return c.json(overlapRefusal(overlap), 409)
  const continuation = await writeContinuation(db, user, parent, { reason, floatUsd, floatKhr, openedAt: reopenedAt,
    note: optionalText(body.opening_note), deviceName: c.req.header('X-Device-Name') || null,
    timeReview: await reopenCarriedReview(c.env, parent),
    afterCancellation: false, auditAction: 'shift.reopen', request: mutationRequest(body, id) })
  if (!continuation.changed || !continuation.shift) return c.json({ error: 'This shift segment was already reopened or changed concurrently.' }, 409)
  const reopened = continuation.shift
  // A reopen is posted under the original cashier's name, so it names who reopened it: the
  // stored reopened_by_user_name (what writeContinuation just wrote). The open push that
  // replaces a CANCELLED shift goes through a different route and says nothing of the kind.
  announceShiftReport(c, reopened, 'reopen', { reopenedBy: reopened.reopened_by_user_name ?? displayName(user) })
  return c.json({ shift: await presentShift(db, user, reopened), reopened_from_shift_id: parent.id }, 201)
})

app.patch('/:id', async (c) => {
  const user = c.get('user'); const denied = shiftPermissionError(c, user); if (denied) return denied
  const id = Number(c.req.param('id')); if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'Invalid shift id.' }, 400)
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>; const reason = requiredReason(body.reason)
  const expectedRevision = Number(body.expected_revision)
  if (body.expected_revision == null || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return c.json({ error: 'A valid expected revision is required.' }, 400)
  }
  if (!reason) return c.json({ error: 'A reason is required.' }, 400)
  const db = getDb(c.env); const before = await readShiftById(db, id)
  if (!before) return c.json({ error: 'Shift not found.' }, 404)
  // Amending is open to any POS account (14 Sep ruling) but only over a record it can see; a
  // shift it cannot see answers as if absent, before its state is revealed by the checks below.
  if (!canSeeShift(user, await readShiftPolicy(db), before)) return c.json({ error: 'Shift not found.' }, 404)
  if (before.cancelled_at) return c.json({ error: 'A cancelled shift cannot be amended.' }, 409)
  if (!canAmendShift(user, before)) return c.json({ error: 'Shift permission is required to amend this shift.' }, 403)
  // A record on a retired branch is read-only (N7): amending it would rewrite
  // the drawer of a branch that no longer trades, with nobody there to count.
  if (Number(before.branch_active) === 0) return c.json(inactiveBranchRefusal(before), 409)
  if (before.revision !== expectedRevision) return c.json({ error: 'Shift changed concurrently. Reload and try again.' }, 409)
  const iso = (key: string, fallback: string | null) => {
    if (!(key in body)) return fallback
    if (body[key] == null || body[key] === '') return null
    const parsed = new Date(String(body[key])); return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString()
  }
  const requestedOpenedAt = iso('opened_at', before.opened_at); const requestedClosedAt = iso('closed_at', before.closed_at)
  if (!requestedOpenedAt || requestedClosedAt === undefined) return c.json({ error: 'Invalid shift timestamp.' }, 400)
  if (!canManageShifts(user) && timesChanged(before, requestedOpenedAt, requestedClosedAt)) return c.json(SHIFT_TIME_ADMIN_ONLY, 409)
  const now = Date.now()
  const openedMs = withinServerClock(utcMs(requestedOpenedAt), now)
  const closedMs = requestedClosedAt ? withinServerClock(utcMs(requestedClosedAt), now) : null
  if (openedMs == null || (requestedClosedAt && closedMs == null)) return c.json({ error: 'Shift time cannot be in the future.' }, 400)
  // Only a time the caller actually sent is re-stamped. An untouched
  // timestamp passes through verbatim: rewriting it would register a change
  // the operator never made, and readAdjacentShift compares the stored text.
  const openedAt = 'opened_at' in body ? new Date(openedMs).toISOString() : requestedOpenedAt
  const closedAt = closedMs == null ? null : 'closed_at' in body ? new Date(closedMs).toISOString() : requestedClosedAt
  if (businessDateFor(openedAt) !== before.business_date) return c.json({ error: 'Opening time must remain within the shift business date.' }, 400)
  if (before.closed_at && !closedAt) return c.json({ error: 'Closed shifts cannot be reopened.' }, 400)
  if (!before.closed_at && closedAt) return c.json({ error: 'Open shifts must be closed through the close action.' }, 400)
  if (closedAt && utcMs(closedAt) < utcMs(openedAt)) return c.json({ error: 'Closing time cannot be before opening time.' }, 400)
  const openingUsdParsed = 'opening_float_usd' in body
    ? countedMoney(body.opening_float_usd) : { ok: true as const, value: before.opening_float_usd }
  const openingKhrParsed = 'opening_float_khr' in body
    ? countedMoney(body.opening_float_khr) : { ok: true as const, value: before.opening_float_khr }
  const additionalUsdParsed = 'additional_cash_usd' in body
    ? additionalMoney(body.additional_cash_usd) : { ok: true as const, value: before.additional_cash_usd ?? 0 }
  const additionalKhrParsed = 'additional_cash_khr' in body
    ? additionalMoney(body.additional_cash_khr) : { ok: true as const, value: before.additional_cash_khr ?? 0 }
  // The counted drawer stays OPTIONAL after the close, exactly as it is at the
  // close itself: a shift that was ended without a count must still be
  // amendable (opening time, notes, the closing timestamp), and requiring the
  // count here would have made every such row permanently unamendable.
  const closingUsdParsed = closedAt && 'closing_counted_usd' in body
    ? countedMoney(body.closing_counted_usd) : { ok: true as const, value: before.closing_counted_usd }
  const closingKhrParsed = closedAt && 'closing_counted_khr' in body
    ? countedMoney(body.closing_counted_khr) : { ok: true as const, value: before.closing_counted_khr }
  if (!openingUsdParsed.ok || !openingKhrParsed.ok || !additionalUsdParsed.ok || !additionalKhrParsed.ok || !closingUsdParsed.ok || !closingKhrParsed.ok) {
    return c.json({ error: 'Shift cash counts must be finite, non-negative numbers.' }, 400)
  }
  const openingUsd = openingUsdParsed.value; const openingKhr = openingKhrParsed.value
  const additionalUsd = additionalUsdParsed.value; const additionalKhr = additionalKhrParsed.value
  const closingUsd = closingUsdParsed.value; const closingKhr = closingKhrParsed.value
  // Only a riel count this amend changes is asked; a count stored before the rule is kept as it is.
  if ([[openingKhr, before.opening_float_khr], [additionalKhr, before.additional_cash_khr ?? 0], [closingKhr, before.closing_counted_khr]]
    .some(([next, stored]) => !sameCountValue(next, stored, 0.5) && !rielCashAmountValid(next))) return c.json(RIEL_COUNT_REFUSAL, 400)
  if (before.has_reopened_child && closedAt
    && (!sameCountValue(closingUsd, before.closing_counted_usd, 0.005) || !sameCountValue(closingKhr, before.closing_counted_khr, 0.5))) {
    return c.json(SHIFT_COUNT_LOCKED_BY_REOPEN, 409)
  }
  const parentOfBefore = before.parent_shift_id == null ? null : await readShiftById(db, before.parent_shift_id)
  if (parentOfBefore && !parentOfBefore.cancelled_at
    && (!sameCountValue(openingUsd, before.opening_float_usd, 0.005) || !sameCountValue(openingKhr, before.opening_float_khr, 0.5))) {
    return c.json(SHIFT_FLOAT_LOCKED_BY_REOPEN, 409)
  }
  const beforeStored = storedShift(before)
  const after = { ...beforeStored, opened_at: openedAt,
    opening_float_usd: openingUsd, opening_float_khr: openingKhr,
    additional_cash_usd: additionalUsd, additional_cash_khr: additionalKhr,
    opening_note: 'opening_note' in body ? optionalText(body.opening_note) : before.opening_note,
    closed_at: closedAt,
    closing_counted_usd: closedAt ? closingUsd : null,
    closing_counted_khr: closedAt ? closingKhr : null,
    closing_note: closedAt ? ('closing_note' in body ? optionalText(body.closing_note) : before.closing_note) : null,
    revision: before.revision + 1 }
  if (before.parent_shift_id != null) {
    const parentTerminatedAt = parentOfBefore?.cancelled_at ?? parentOfBefore?.closed_at
    if (!parentTerminatedAt || utcMs(openedAt) < utcMs(parentTerminatedAt)) {
      return c.json({ error: 'Opening time cannot be before the parent shift ended.' }, 400)
    }
  }
  if (before.has_reopened_child) {
    const child = await readChild(db, before.id)
    if (!closedAt || (child && utcMs(closedAt) > utcMs(child.opened_at))) {
      return c.json({ error: 'Closing time cannot be after the reopened segment began.' }, 400)
    }
  }
  if (openedAt !== before.opened_at || closedAt !== before.closed_at) {
    const overlap = await intervalError(db, beforeStored, openedAt, closedAt)
    if (overlap) return c.json(overlapRefusal(overlap), 400)
  }
  const timeReview = canManageShifts(user) ? await timeReviewAfterEdit(c.env, db, reviewerName(user), before, openedAt, closedAt, now) : null
  const comparableBefore = { ...beforeStored }; delete (comparableBefore as Partial<ShiftRow>).revision
  const comparableAfter = { ...after }; delete (comparableAfter as Partial<ShiftRow>).revision
  if (JSON.stringify(comparableBefore) === JSON.stringify(comparableAfter)) return c.json({ error: 'No shift fields changed.' }, 400)
  const nowIso = new Date().toISOString(); const actorName = displayName(user)
  const results = await db.batch([
    { sql: `UPDATE shift_sessions SET opened_at=@openedAt,
        opening_float_usd=@storedOpeningUsd, opening_float_khr=@storedOpeningKhr,
        opening_float_usd_registered=@openingUsdRegistered, opening_float_khr_registered=@openingKhrRegistered,
        opening_note=@openingNote, additional_cash_usd=@additionalUsd, additional_cash_khr=@additionalKhr,
        closed_at=@closedAt, closing_counted_usd=@closingUsd, closing_counted_khr=@closingKhr,
        closing_note=@closingNote, revision=revision+1, updated_at=@updatedAt WHERE id=@id AND revision=@revision`,
      params: { id, revision: expectedRevision, openedAt: after.opened_at,
        storedOpeningUsd: after.opening_float_usd ?? 0, storedOpeningKhr: after.opening_float_khr ?? 0,
        openingUsdRegistered: after.opening_float_usd == null ? 0 : 1,
        openingKhrRegistered: after.opening_float_khr == null ? 0 : 1,
        openingNote: after.opening_note, additionalUsd: after.additional_cash_usd, additionalKhr: after.additional_cash_khr,
        closedAt: after.closed_at,
        closingUsd: after.closing_counted_usd, closingKhr: after.closing_counted_khr, closingNote: after.closing_note, updatedAt: nowIso } },
    { sql: `INSERT INTO shift_session_amendments (shift_session_id, actor_user_id, actor_name, reason, before_json, after_json, created_at)
        SELECT @id,@actorId,@actorName,@reason,@beforeJson,@afterJson,@createdAt FROM shift_sessions
        WHERE changes()=1 AND id=@id AND revision=@newRevision`,
      params: { id, actorId: user.id, actorName, reason, beforeJson: JSON.stringify(beforeStored),
        afterJson: JSON.stringify(timeReview ? { ...after, time_review: timeReview } : after), createdAt: nowIso, newRevision: after.revision } },
    { sql: transitionAuditSql(), params: { actorId: user.id, actorName, action: 'shift.amend', shiftId: id,
        details: JSON.stringify({ reason, revision: after.revision, request: mutationRequest(body, id) }), oldValue: JSON.stringify(beforeStored),
        newValue: JSON.stringify(after), deviceName: c.req.header('X-Device-Name') || null } },
  ])
  const changed = batchChanges(results[0])
  if (!(changed > 0)) return c.json({ error: 'Shift changed concurrently. Reload and try again.' }, 409)
  const saved = await readShiftById(db, id)
  if (!saved || saved.revision !== after.revision) return c.json({ error: 'Shift changed concurrently. Reload and try again.' }, 409)
  // The re-sent report names the account that amended it: the same name the amendment
  // record and the audit row above carry (displayName: the username), so the chat and
  // the app agree -- never a phone number or an email.
  announceShiftReport(c, saved, 'amend', { amendedBy: actorName })
  // An amendment that CLOSES an open shift is a close; one that edits an
  // already closed shift is not, and schedules no second overview.
  if (!before.closed_at && saved.closed_at) scheduleOverviewAfterClose(c, saved)
  return c.json({ shift: await presentShift(db, user, saved) }, 200)
})

export default app
