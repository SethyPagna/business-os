import Sentences from '../shared/Sentences.tsx'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createBusinessDayWatch, listenForBusinessDay, readShowsDay, type ShiftDayRead } from './businessDayWatch.ts'
import ArrowRightLeft from 'lucide-react/dist/esm/icons/arrow-right-left.js'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import Modal from '../shared/Modal'
import { actorReadStorageKey, captureActorReadScope, isActorReadScopeCurrent, type ActorReadScope } from '../../api/actorReadScope.ts'
import { useApp } from '../../AppContext'
import { resolveLeavePosPage } from '../../app/landingPage.ts'
import { NAV_ITEMS } from '../shared/navigationConfig.ts'
import { isAdminControlUser, type PermissionUser } from '../../utils/permissions.ts'
import { useSavingGate } from '../../utils/useSavingGate.ts'
import { CheckConnectionButton } from '../shared/SavingBlockedNote.tsx'
import { fmtDate, fmtDateOnly, fmtDateTime24, parseServerTimestampMs } from '../../utils/formatters.ts'
import { closeShift, closeShiftById, fetchCurrentShift, openShift, pendingShiftMutation, shiftClosingCounts, shiftLocalDateTimeFromMs, shiftOpeningCounts, type Shift, type ShiftState } from '../../api/shiftTransport.ts'
import { LATE_CLOSE_DEFAULT_TIME, LATE_REASON_MAX, lateCloseDefaultTime, lateCloseIsoForTime, lateReason } from '../shifts/shiftLateClose.ts'
import { shiftCountIssue, shiftRielCountInvalid } from '../shifts/shiftCountRules.ts'
import { TimeEntryInput } from '../shared/DateEntryInput.tsx'
import ShiftCashBreakdown from '../shifts/ShiftCashBreakdown.tsx'
import ShiftHeaderRow from '../shifts/ShiftHeaderRow.tsx'
import ShiftCountPair, { ShiftSubmitRow, shiftCashUsedLabels, shiftCountBlockerKey } from '../shifts/ShiftCountFields.tsx'
import { shiftAdditionalCash, shiftExpectedWithTypedAdditional, shiftFiguresForViewer, shiftHasUsd, shiftMoneyText, shiftTypedHasUsd } from '../shifts/shiftReportModel.ts'
import { retiredBranchNotice } from '../shifts/retiredBranchNotice.ts'
import { shiftCloseTimeRefusalText } from '../shifts/shiftCloseTimeError.ts'

function closingCountInvalid(value: string): boolean {
  return value.trim() !== '' && shiftClosingCounts(value, null).usd == null
}

/**
 * S4R4-5 -- the cash-drawer shift gate for POS.
 *
 * Owner's rule (2026-09-04): the first use of POS each day prompts the
 * employee to register the drawer's opening float and keeps prompting until
 * they do; registration happens once per day; ending the shift is manual and
 * happens once.
 *
 * Two things this deliberately does NOT do:
 *
 *  - It does not render a stub that expands once a field is answered. The
 *    real form is there from first paint, both currency fields visible,
 *    per the standing no-progressive-float rule.
 *  - It does not let the operator dismiss the prompt. There is no ✕ and no
 *    backdrop-close, because "will prompt until it is registered" is the whole
 *    requirement -- a closable prompt is one the till never registers. The
 *    shared Modal explicitly omits its Close affordance for this mandatory
 *    workflow, so keyboard and screen-reader users are not offered an enabled
 *    control that cannot act.
 *
 * And one thing it stopped doing on 2026-09-06: refusing silently. The Start
 * and End buttons used to be `disabled` until BOTH currencies were typed, with
 * nothing on screen saying so (owner: "it did not allow to continue when
 * save ... i had to enter the usd as well as khmer riel"). A blank count is
 * now recorded as 0 -- the field's placeholder and the hint under the pair say
 * so -- the action is allowed once either field has a value, and whenever it
 * cannot proceed the reason is printed beside the button (ShiftSubmitRow).
 *
 * The gate renders its children (if any) regardless. It overlays the prompt
 * rather than replacing POS, so a cashier can still see the screen they are
 * being asked to open -- and so a transport failure never leaves them staring
 * at a blank page. POS mounts it bare, <ShiftGate />, alongside its other
 * overlays; the children prop is there for a caller that would rather wrap.
 */
// useApp() is typed `unknown` at its source; each component casts to the
// slice it uses. This is ours, and it is the whole of it.
type ShiftGateContext = {
  t: (key: string) => string
  notify: (message: unknown, type?: string, duration?: number) => void
  // The shop's own money formatters (they carry the configured currency
  // symbols). Taken from the context rather than re-implemented here, so the
  // drawer figures on this screen are printed exactly as POS prints them.
  fmtUSD: (value: unknown) => string
  fmtKHR: (value: unknown) => string
  user?: NonNullable<PermissionUser> & { id?: string | number | null }
  settings?: { shift_scope_mode?: unknown }
  // The way out of the opener's blocking modal: the first page the account can open, and signing out.
  navigateTo?: (pageId: string) => void
  canAccessPage?: (pageId: string) => boolean
  logout?: () => Promise<unknown>
}

/**
 * ONE shift state, shared by every mounted consumer.
 *
 * Why this exists: ShiftGate and EndShiftButton are separate components that
 * both describe the same server row. When each held its own useState and
 * fetched once on mount, the button asked BEFORE the shift existed, got
 * can_end:false, rendered nothing -- and never asked again. Registering the
 * shift updated only the gate’s copy, so the End Shift control stayed invisible
 * for the rest of the session and came back only on a full page reload. That is
 * the defect the owner reported on 2026-09-04: "shift are not seen with option
 * to close shift".
 *
 * Two components describing one row must not keep two copies of it. Every read
 * and every write goes through here, so a registration or a close is visible to
 * both immediately.
 */
const sharedShifts = new Map<string, ShiftState | null>()
const sharedShiftFailures = new Set<string>()
const shiftSubscribers = new Set<(key: string, next: ShiftState | null) => void>()
// De-dupes the mount fetch: both components mount together on POS open, and
// without this they would each ask the Worker for the same row.
const shiftInflight = new Map<string, { request: Promise<ShiftDayRead>; scope: ActorReadScope }>()
const shiftScopes = new Map<string, ActorReadScope>()
export const SHIFT_BRANCH_CHANGED_EVENT = 'business-os:pos-branch-changed'
export const SHIFT_STATE_CHANGED_EVENT = 'business-os:shift-state-changed'

export function shiftCacheKey(userId: unknown, branchId: number | null, scopeMode: unknown): string {
  const user = String(userId ?? 'anonymous')
  const branch = branchId == null ? 'request-branch' : String(branchId)
  const mode = scopeMode === 'shop_wide' ? 'shop_wide' : 'per_account'
  const scope = captureActorReadScope('shifts')
  // Not the read revision: a shift write moves it, and the mounted controls must keep the drawer they publish to.
  const key = actorReadStorageKey(`${user}:${branch}:${mode}`, { ...scope, revision: '' })
  shiftScopes.set(key, scope)
  return key
}

/** Publish a new shift state to every mounted consumer. Writes call this. */
export function publishShift(key: string, next: ShiftState | null) {
  const scope = shiftScopes.get(key)
  if (!scope || !isActorReadScopeCurrent(scope, false)) return
  sharedShifts.set(key, next)
  for (const notify of shiftSubscribers) notify(key, next)
}

export function useSharedShift(branchId: number | null, userId: unknown, scopeMode: unknown) {
  const key = shiftCacheKey(userId, branchId, scopeMode)
  const [loadedKey, setLoadedKey] = useState(key)
  const [state, setState] = useState<ShiftState | null>(() => sharedShifts.get(key) ?? null)
  const [loading, setLoading] = useState(() => !sharedShifts.has(key))
  const [failed, setFailed] = useState(() => sharedShiftFailures.has(key))

  useEffect(() => {
    setLoadedKey(key)
    setState(sharedShifts.get(key) ?? null)
    setLoading(!sharedShifts.has(key))
    setFailed(sharedShiftFailures.has(key))
    const subscriber = (changedKey: string, next: ShiftState | null) => {
      if (changedKey === key) {
        setState(next)
        setLoading(false)
        setFailed(sharedShiftFailures.has(key))
      }
    }
    shiftSubscribers.add(subscriber)
    return () => { shiftSubscribers.delete(subscriber) }
  }, [key])

  const refresh = useCallback((): Promise<ShiftDayRead> => {
    const owner = shiftScopes.get(key)
    if (!owner || !isActorReadScopeCurrent(owner, false)) return Promise.resolve({ ok: false, businessDate: null })
    setLoading(true)
    const pending = shiftInflight.get(key)
    // A read begun before a shift write answers with the old drawer: it is not shared with the read that follows.
    if (!pending || !isActorReadScopeCurrent(pending.scope)) {
      const scope = captureActorReadScope('shifts')
      const request = fetchCurrentShift(branchId)
        .then((next): ShiftDayRead => {
          if (!isActorReadScopeCurrent(scope)) return { ok: false, businessDate: null }
          sharedShiftFailures.delete(key); publishShift(key, next)
          return { ok: true, businessDate: next?.shift?.business_date ?? null }
        })
        // Leave the shared state null. A read failure must NOT be treated as
        // "registered" -- that would silently skip the prompt for the whole
        // day. Null shows nothing yet and the next open re-asks.
        .catch((): ShiftDayRead => { if (isActorReadScopeCurrent(scope)) { sharedShiftFailures.add(key); publishShift(key, null) } return { ok: false, businessDate: null } })
        .finally(() => { if (shiftInflight.get(key)?.request === request) shiftInflight.delete(key) })
      shiftInflight.set(key, { request, scope })
    }
    return shiftInflight.get(key)!.request
  }, [branchId, key])

  const revision = captureActorReadScope('shifts').revision
  useEffect(() => { void refresh() }, [refresh, revision])
  useEffect(() => {
    const refreshChangedShift = () => { void refresh() }
    window.addEventListener(SHIFT_STATE_CHANGED_EVENT, refreshChangedShift)
    return () => { window.removeEventListener(SHIFT_STATE_CHANGED_EVENT, refreshChangedShift) }
  }, [refresh])

  const publish = (next: ShiftState | null) => {
    const scope = shiftScopes.get(key)
    if (!scope || !isActorReadScopeCurrent(scope, false)) return
    sharedShiftFailures.delete(key)
    publishShift(key, next)
  }

  // A branch/user change renders before its effect: hide the previous row.
  // A specific branch must never populate the distinct unassigned cache.
  return { state: loadedKey === key ? state : null, loading: loadedKey !== key || loading,
    failed: loadedKey === key && failed, refresh, publish }
}

/**
 * The wall clock, re-read while a shift panel is on screen.
 *
 * Both panels have to name a moment that has NOT been written yet: the
 * registration prompt shows the instant `POST /open` will stamp, and the close
 * panel shows the instant `POST /close` will stamp -- both are
 * `new Date().toISOString()` taken server-side at the moment the request
 * lands. A value frozen when the panel opened would be wrong by however long
 * the cashier spends counting the drawer, and the till would print a closing
 * time that is not the one stored. 30 s keeps the displayed HH:mm honest
 * without re-rendering a modal every second, and the interval only runs while
 * `active`, so a closed panel costs nothing.
 */
function useWallClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => { window.clearInterval(timer) }
  }, [active])
  return now
}

/**
 * "8 hr 47 min" between an opening timestamp and a later instant.
 *
 * Hours and minutes rather than a bare HH:mm, because "08:47" next to two real
 * clock times reads as a third clock time. parseServerTimestampMs is used
 * rather than Date.parse so a timezone-less server stamp is read as UTC --
 * `opened_at` is ISO today, but the same row is also what a future reader
 * (a report, an export) would hand this function.
 */
function formatShiftDuration(openedAt: string | null | undefined, endMs: number, t: (key: string) => string): string {
  const startMs = parseServerTimestampMs(openedAt)
  if (!Number.isFinite(startMs) || endMs < startMs) return '—'
  const minutes = Math.floor((endMs - startMs) / 60_000)
  return `${Math.floor(minutes / 60)} ${t('shift_hours_short')} ${minutes % 60} ${t('shift_minutes_short')}`
}

type ShiftFact = { label: string; value: React.ReactNode }

/** The carry-over close form's own draft -- see useCarryOverClose below. */
type CarryOverCloseDraft = {
  reason: string
  /** 'HH:mm' on the shift's own day; the default 23:59 sends no time and the Worker stamps 23:59:59. */
  time: string
  countedUsd: string
  countedKhr: string
  additionalUsd: string
  additionalKhr: string
  note: string
}

/**
 * The shift's own facts as a compact strip: two columns of label-over-value
 * cells on an ivory ground, so the clock, the duration and the drawer figures
 * are read at a glance instead of as a list of sentences.
 *
 * `leading-relaxed` is not decoration: Khmer stacks diacritics above and below
 * the base glyph, and a line box sized to Latin text clips them -- these
 * labels are Khmer for half the shop. Two columns hold at 375px because the
 * longest value is a 16-character date-time; money pairs may wrap to a second
 * line inside their cell, which is what `break-words` is for.
 */
function ShiftFactStrip({ facts, accent = false }: { facts: Array<ShiftFact | null | false>; accent?: boolean }) {
  const shown = facts.filter((fact): fact is ShiftFact => !!fact)
  return (
    <dl className={`grid grid-cols-2 gap-x-3 gap-y-2 rounded-lg border px-3 py-2 ${
      accent
        ? 'border-[color-mix(in_srgb,var(--ui-accent,#9c7a3c)_35%,transparent)] bg-[color-mix(in_srgb,var(--ui-accent,#9c7a3c)_10%,transparent)]'
        : 'border-black/10 bg-stone-50 dark:border-white/10 dark:bg-zinc-800/60'
    }`}
    >
      {shown.map((fact) => (
        <div key={fact.label} className="min-w-0 leading-relaxed">
          <dt className="text-[11px] text-gray-500 dark:text-gray-400">{fact.label}</dt>
          <dd className="break-words text-[13px] font-medium tabular-nums text-zinc-800 dark:text-zinc-100">{fact.value}</dd>
        </div>
      ))}
    </dl>
  )
}

// The admin density: 32px controls, 13px text. 36px under 640px for touch.
const DENSE_BUTTON = 'btn-primary min-h-0 h-9 px-3 py-0 text-[13px] sm:h-8'
// The STEP SWITCH beside it. Same height, plainly secondary: it moves the one
// non-dismissible modal from the carry-over step to the register step, and it
// must never read as a way to close the modal.
const DENSE_STEP_BUTTON = 'min-h-0 h-9 rounded-lg border border-black/15 px-3 text-[13px] font-medium leading-relaxed text-zinc-700 hover:bg-black/5 disabled:opacity-50 sm:h-8 dark:border-white/20 dark:text-zinc-200 dark:hover:bg-white/5'
const DENSE_TEXT_INPUT = 'h-10 text-base sm:h-8 sm:text-[13px] w-full rounded-lg border border-gray-300 bg-white px-2.5 text-zinc-900 disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100'

/**
 * The optional note, folded behind one small affordance until it is wanted.
 * Most shifts carry no note, and an always-open text field is a third box
 * competing with the two that matter. Once the note has text it stays open,
 * so a typed note is never hidden behind its own toggle.
 */
function NoteFold({ note, onChange, disabled }: { note: string; onChange: (value: string) => void; disabled: boolean }) {
  const { t } = useApp() as ShiftGateContext
  const [opened, setOpened] = useState(false)
  if (!opened && note.trim() === '') {
    return (
      <button
        type="button" onClick={() => setOpened(true)} disabled={disabled}
        className="text-xs font-medium text-[color:var(--ui-accent,#9c7a3c)] hover:underline disabled:opacity-50"
      >
        + {t('shift_add_note')}
      </button>
    )
  }
  return (
    <label className="block">
      <span className="block text-xs font-medium leading-relaxed text-zinc-700 dark:text-zinc-200">{t('note')}</span>
      <input
        type="text" className={`mt-1 ${DENSE_TEXT_INPUT}`} autoFocus={opened}
        value={note} onChange={(event) => onChange(event.target.value)} disabled={disabled}
      />
    </label>
  )
}

/** What both entry points hold: one draft, one submit, one set of reasons. */
type CarryOverCloseForm = {
  draft: CarryOverCloseDraft
  /** The shift's business day: the closing time is a time on it. */
  day: string
  set: (patch: Partial<CarryOverCloseDraft>) => void
  dirty: boolean
  busy: boolean
  pending: boolean
  reason: string | null
  submit: () => Promise<void>
  /** The last refusal of the close, in the operator's words; null once a new attempt starts. */
  failure: string | null
  /** The cash count is not asked while a later segment (today's shift) is open: the Worker refuses it. */
  countHidden: boolean
}

/** The late close's reason and day-bounded time, shared by the POS prompt, the POS header panel and the Shifts popup. */
export function LateCloseFields({ reason, time, day, onReason, onTime, disabled }: {
  reason: string; time: string; day: string; onReason: (value: string) => void; onTime: (value: string) => void; disabled: boolean
}) {
  const { t } = useApp() as ShiftGateContext
  const timeLabel = t('shift_late_time').replace('{date}', fmtDateOnly(day))
  return (
    <>
      <label className="block">
        <span className="block text-xs font-medium leading-relaxed text-zinc-700 dark:text-zinc-200">{t('shift_late_reason')}</span>
        <input
          type="text" className={`mt-1 ${DENSE_TEXT_INPUT}`} autoFocus maxLength={LATE_REASON_MAX} aria-label={t('shift_late_reason')}
          value={reason} onChange={(event) => onReason(event.target.value)} disabled={disabled}
        />
      </label>
      <div>
        <span className="block text-xs font-medium leading-relaxed text-zinc-700 dark:text-zinc-200">{timeLabel}</span>
        <TimeEntryInput className="mt-1" value={time} disabled={disabled} onChange={onTime} t={t} ariaLabel={timeLabel} />
        <p className="mt-1 text-[11px] leading-relaxed text-gray-500 dark:text-gray-400"><Sentences text={t('shift_late_time_hint')} /></p>
      </div>
    </>
  )
}

/** The late close's count: asked as "Cash in drawer now" while no later segment is open, otherwise "Not counted (closed late)". */
export function LateCountField({ hidden, usd, khr, onUsd, onKhr, disabled }: {
  hidden: boolean; usd: string; khr: string; onUsd: (value: string) => void; onKhr: (value: string) => void; disabled: boolean
}) {
  const { t } = useApp() as ShiftGateContext
  if (hidden) return <p role="status" className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">{t('shift_late_not_counted')}</p>
  return (
    <ShiftCountPair
      dense disabled={disabled}
      label={t('shift_late_count_now')} usdLabel={t('shift_counted_usd')} khrLabel={t('shift_counted_khr')}
      hint={t('shift_late_count_hint')} usd={usd} khr={khr} onUsd={onUsd} onKhr={onKhr}
    />
  )
}

/**
 * ONE carry-over close, for both places that offer it: the registration
 * prompt's first step and the POS header's own panel.
 *
 * It was implemented twice for a day, and the two copies immediately drifted:
 * the header seeded a closing time the Worker always refused, and the prompt's
 * copy ignored `pendingShiftMutation` entirely -- so a lost acknowledgement
 * would have replayed a frozen body while the form showed a fresh prefill, and
 * reported the unresolved write as a red error toast instead of leaving it to
 * the shared unresolved banner. One definition is the fix for both.
 */
function useCarryOverClose(shift: Shift | null, closeBefore: string | null | undefined, onClosed: () => void): CarryOverCloseForm {
  const { t, notify, fmtUSD, fmtKHR, user } = useApp() as ShiftGateContext
  const actorId = user?.id ?? undefined
  const savingGate = useSavingGate()
  const countHidden = !!closeBefore
  const [draft, setDraft] = useState<CarryOverCloseDraft>(
    { reason: '', time: LATE_CLOSE_DEFAULT_TIME, countedUsd: '', countedKhr: '', additionalUsd: '', additionalKhr: '', note: '' })
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const shiftId = shift?.id
  const businessDate = shift?.business_date ?? ''
  const ownOpenedAt = shift?.opened_at

  useEffect(() => {
    if (shiftId == null) return
    // The retry-replay contract, exactly as the live close honours it: an
    // unacknowledged request stays frozen in storage, so the form shows THAT
    // body and offers Retry. A fresh prefill here would replay values the
    // cashier never saw.
    const saved = pendingShiftMutation(actorId, shiftId)
    const body = saved?.action === 'close' ? saved.body : null
    const text = (key: string) => (body?.[key] == null ? '' : String(body[key]))
    const savedMs = Date.parse(String(body?.closed_at ?? ''))
    setPending(body != null)
    setFailure(null)
    // Seeded ONCE per row: the end of the shift's own day, unless the frozen request chose another time.
    setDraft({
      reason: text('reason'),
      time: Number.isFinite(savedMs) ? shiftLocalDateTimeFromMs(savedMs).slice(11, 16)
        : body != null ? LATE_CLOSE_DEFAULT_TIME : lateCloseDefaultTime(businessDate, closeBefore, ownOpenedAt),
      countedUsd: text('closing_counted_usd'), countedKhr: text('closing_counted_khr'),
      additionalUsd: text('additional_cash_usd'), additionalKhr: text('additional_cash_khr'),
      note: text('closing_note'),
    })
  }, [shiftId, actorId, businessDate, closeBefore, ownOpenedAt])

  // A late close always needs a reason, and a time that lies on the shift's own day.
  const blocker = lateReason(draft.reason) == null ? 'reason' as const
    : lateCloseIsoForTime(businessDate, draft.time) == null ? 'time' as const
    : closingCountInvalid(draft.countedUsd) || closingCountInvalid(draft.countedKhr)
      || closingCountInvalid(draft.additionalUsd) || closingCountInvalid(draft.additionalKhr) ? 'invalid' as const
    : shiftRielCountInvalid(draft.countedKhr) || shiftRielCountInvalid(draft.additionalKhr) ? 'riel_cash' as const : null

  const submit = async () => {
    if (busy || !shift || blocker) return
    if (savingGate.blocked) return notify(savingGate.reason, 'error')
    const counts = shiftClosingCounts(countHidden ? '' : draft.countedUsd, countHidden ? '' : draft.countedKhr)
    setBusy(true)
    setFailure(null)
    try {
      // Owner A74: any time on the shift's own day. The default (23:59) sends none and the Worker stamps 23:59:59.
      const result = await closeShiftById(shift.id, {
        actorId,
        expectedRevision: shift.revision,
        closedAt: draft.time === LATE_CLOSE_DEFAULT_TIME ? undefined : lateCloseIsoForTime(businessDate, draft.time) ?? undefined,
        reason: lateReason(draft.reason),
        closingCountedUsd: counts.usd,
        closingCountedKhr: counts.khr,
        additionalCashUsd: draft.additionalUsd.trim() === '' ? null : Number(draft.additionalUsd),
        additionalCashKhr: draft.additionalKhr.trim() === '' ? null : Number(draft.additionalKhr),
        closingNote: draft.note.trim() || null,
      })
      setPending(false)
      // Re-read /current rather than patch the shared state from this write:
      // the close response does not carry previous_open_shift, and only
      // /current can say whether another earlier shift is still open.
      window.dispatchEvent(new Event(SHIFT_STATE_CHANGED_EVENT))
      onClosed()
      // The panel is gone on success, so the toast is the only confirmation
      // the cashier gets: it names the drawer that was written and the moment
      // it was FILED UNDER, not a bare "done".
      notify(result.shift
        ? `${t('shift_close_saved')} ${shiftMoneyText({ usd: result.shift.closing_counted_usd, khr: result.shift.closing_counted_khr }, shiftHasUsd(result.shift), fmtUSD, fmtKHR)}`
          + (result.shift.closed_at ? ` · ${fmtDateTime24(result.shift.closed_at)}` : '')
        : t('shift_close_saved'))
    } catch (e) {
      // An unacknowledged write is not an error the cashier can act on: the
      // shared unresolved banner owns it and this button becomes Retry, which
      // replays the frozen body. Anything else is the Worker's own sentence,
      // verbatim -- it is the one that says which time to retype.
      setPending((e as { outcome?: string })?.outcome === 'unknown')
      if ((e as { outcome?: string })?.outcome === 'unknown') return // shared banner owns the unresolved warning
      const refusal = shiftCloseTimeRefusalText(e, t) ?? (e instanceof Error ? e.message : t('shift_end_failed'))
      setFailure(refusal)
      notify(refusal, 'error')
    } finally {
      setBusy(false)
    }
  }

  return {
    draft, busy, pending, submit, failure, day: shift?.business_date ?? '',
    set: (patch) => setDraft((current) => ({ ...current, ...patch })),
    dirty: draft.reason.trim() !== '' || draft.countedUsd.trim() !== '' || draft.countedKhr.trim() !== ''
      || draft.additionalUsd.trim() !== '' || draft.additionalKhr.trim() !== '' || draft.note.trim() !== '',
    reason: savingGate.blocked ? savingGate.reason
      : blocker === 'reason' ? t('shift_late_reason_blank')
      : blocker === 'time' ? t('shift_late_close_outside_day')
      : blocker ? t(shiftCountBlockerKey(blocker)) : null,
    countHidden,
  }
}

/**
 * WHICH shift this is, from first paint: the code, when it was opened (the
 * formatted day-first stamp names the earlier day), WHO opened it and the
 * drawer it started with -- the facts the cashier needs to recognise the row
 * before they put a closing time on it. Both entry points show it, and so does
 * the locked state that offers no close at all.
 *
 * The username is on it because every history surface in this app names the
 * acting account, and this one decides whether the locked message ("only the
 * shift owner or an administrator") is about you. It is the same `user_name`
 * the row already carries (the Worker's displayName prefers the username) and
 * the same one the shift summary prints, so nothing new is exposed.
 *
 * And the BOUND, when the server states one: the instant this close has to
 * precede. Without it the prefilled time is a number the cashier cannot check,
 * and a 409 naming "the next shift segment" names a segment they never saw.
 */
function CarryOverIntro({ shift, closeBefore, mustClose = false }: { shift: Shift; closeBefore?: string | null; mustClose?: boolean }) {
  const { t, fmtUSD, fmtKHR } = useApp() as ShiftGateContext
  return (
    <>
      <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
        <Sentences text={mustClose ? t('shift_must_close_hint') : t('shift_previous_open_hint')} />
      </p>
      <ShiftHeaderRow shift={shift} />
      <ShiftFactStrip facts={[
        { label: t('shift_opened_at'), value: fmtDateTime24(shift.opened_at) },
        { label: t('shift_opened_with'), value: shiftMoneyText({ usd: shift.opening_float_usd, khr: shift.opening_float_khr }, shiftHasUsd(shift), fmtUSD, fmtKHR) },
        !!closeBefore && { label: t('shift_previous_open_close_before'), value: fmtDateTime24(closeBefore) },
      ]}
      />
    </>
  )
}

/**
 * The carry-over close form itself -- one definition, two callers. The fields
 * are frozen while the write is in flight or unacknowledged, so what is on
 * screen is always the body that will be sent.
 */
function CarryOverCloseFields({ form, secondary, mustClose = false }: { form: CarryOverCloseForm; secondary?: React.ReactNode; mustClose?: boolean }) {
  const { t } = useApp() as ShiftGateContext
  const savingGate = useSavingGate()
  const frozen = form.busy || form.pending
  return (
    <>
      <LateCloseFields
        reason={form.draft.reason} time={form.draft.time} day={form.day} disabled={frozen}
        onReason={(value) => form.set({ reason: value })} onTime={(value) => form.set({ time: value })}
      />

      {/* Opening float -> additional change used -> closing count, the same
          order and the same shared fields as the live close, so one drawer is
          never counted two ways. */}
      <ShiftCountPair
        dense disabled={frozen}
        label={t('shift_additional_cash')} {...shiftCashUsedLabels(t)}
        hint={t('shift_additional_cash_hint')} hintDetail={t('shift_additional_cash_example')}
        usd={form.draft.additionalUsd} khr={form.draft.additionalKhr}
        onUsd={(value) => form.set({ additionalUsd: value })}
        onKhr={(value) => form.set({ additionalKhr: value })}
      />
      <LateCountField
        hidden={form.countHidden} disabled={frozen} usd={form.draft.countedUsd} khr={form.draft.countedKhr}
        onUsd={(value) => form.set({ countedUsd: value })} onKhr={(value) => form.set({ countedKhr: value })}
      />
      <NoteFold note={form.draft.note} onChange={(value) => form.set({ note: value })} disabled={frozen} />

      {/* The opener's blocking modal has no toast to rely on: a refusal stays on screen, with who can still close it. */}
      {mustClose && form.failure ? (
        <p role="alert" className="ui-error"><Sentences text={`${form.failure} ${t('shift_must_close_ask_admin')}`} /></p>
      ) : null}

      {/* Close writes; the secondary (the opener's way out of POS) only leaves
          the screen and never closes the shift. When the
          close cannot proceed the row says why; an unacknowledged one says
          Retry, and the frozen request is what it replays. */}
      <ShiftSubmitRow
        reason={form.reason}
        busy={form.busy} label={form.pending ? t('retry') : t('shift_action_close')}
        onClick={() => void form.submit()}
        buttonClassName={DENSE_BUTTON}
        secondary={<>{savingGate.blocked ? <CheckConnectionButton /> : null}{secondary}</>}
      />
    </>
  )
}

export default function ShiftGate({ children, branchId = null, branchName = null, onSwitchBranch, active = true }: {
  children?: React.ReactNode; branchId?: number | null; branchName?: string | null
  /** False while POS is mounted but not the page on screen: its portal modals must not cover other pages. */
  active?: boolean
  /** N7: move the till to another branch (the retired branch's successor). */
  onSwitchBranch?: (branchId: number) => void
}) {
  // Branch identity is supplied by the till. Until the POS owner wires that
  // existing active-branch value into this prop, null retains the route's
  // legacy unscoped behavior without inventing a branch from unrelated state.
  const { t, notify, fmtUSD, fmtKHR, user, settings, navigateTo, canAccessPage, logout } = useApp() as ShiftGateContext
  const leavePage = resolveLeavePosPage(NAV_ITEMS.map((item) => item.id), canAccessPage ?? (() => true))
  const { state, publish, refresh } = useSharedShift(branchId, user?.id, settings?.shift_scope_mode)
  // A till left open overnight re-reads /current when the Cambodia day changes (and on showing POS, focus or the tab turning visible), so the
  // opening-cash prompt comes back each morning. The day counts as read only after a read that worked and shows the new day; a failed read is tried
  // again every 5 minutes, at most 3 retries a day. Otherwise no timer polls: one timeout to the next midnight, re-armed.
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  const dayWatchRef = useRef<ReturnType<typeof createBusinessDayWatch> | null>(null)
  if (!dayWatchRef.current) dayWatchRef.current = createBusinessDayWatch(() => Date.now(), (day) => refreshRef.current().then((read) => readShowsDay(read, day)))
  useEffect(() => {
    if (!active || !dayWatchRef.current) return
    return listenForBusinessDay(dayWatchRef.current, {
      now: () => Date.now(), win: window, doc: document,
      setTimer: (callback, ms) => window.setTimeout(callback, ms), clearTimer: (handle) => window.clearTimeout(handle as number),
    })
  }, [active])
  const savingGate = useSavingGate()
  const [busy, setBusy] = useState(false)
  const [floatUsd, setFloatUsd] = useState('')
  const [floatKhr, setFloatKhr] = useState('')
  const [note, setNote] = useState('')

  // Registration is optional per currency. Blank means uncounted/unknown;
  // explicit 0 is a measured zero. Invalid non-blank values still block.
  const startBlocker = shiftCountIssue(floatUsd, floatKhr, { blankMeansUncounted: true })

  /**
   * A shift LEFT OPEN on an earlier business day by THIS account, answered by GET /current as `must_close` (owner, 29 Nov 2026: whoever
   * opened it closes it first; every other account is not affected). `undefined` is "the server did not say" (an older Worker, or a write
   * response, which never carries the field) and blocks nothing.
   *
   * It is a modal of its own, not a step of the opening prompt: it shows when today's shift is missing AND when someone else already
   * opened today's shared shift, it has only the late-close form (no "open today's shift instead"), it cannot be dismissed, and it comes
   * back on every read until the row is closed -- after a close /current is re-read and the next own stale row (oldest first) is asked,
   * then the ordinary opening prompt. The way out of POS (Dashboard, sign out) stays in it, so nobody is trapped.
   *
   * A stale tab learns of it from the 409 `close_previous_shift_first` of POST /open, which names the row.
   */
  const [refusedOpen, setRefusedOpen] = useState<{ row: Shift; closeBefore: string | null } | null>(null)
  const [closedHere, setClosedHere] = useState<number[]>([])
  useEffect(() => { setRefusedOpen(null) }, [state])
  const offered = state?.previous_open_shift ?? null
  const mustClose: { row: Shift; closeBefore: string | null } | null = offered?.must_close === true
    ? { row: offered, closeBefore: state?.previous_open_close_before ?? null }
    : refusedOpen
  const mustCloseRow = mustClose && !closedHere.includes(mustClose.row.id) ? mustClose.row : null

  // ONE carry-over close form, the same one the POS header panel renders,
  // handed the bound the WORKER computed rather than a guess made here.
  const carryForm = useCarryOverClose(mustCloseRow, mustClose?.closeBefore, () => {
    if (mustCloseRow) setClosedHere((ids) => [...ids, mustCloseRow.id])
    // Re-read /current at once (the same read the shift-state event asks for; one read when both fire): only the Worker knows whether another own
    // stale row follows, and whether today still has to be registered.
    void refresh()
  })

  const submitOpen = async () => {
    if (busy) return
    const opening = shiftOpeningCounts(floatUsd, floatKhr)
    if (startBlocker) return
    if (savingGate.blocked) return notify(savingGate.reason, 'error')
    setBusy(true)
    try {
      const next = await openShift({
        branchId,
        branchName,
        openingFloatUsd: opening.usd,
        openingFloatKhr: opening.khr,
        openingNote: note.trim() || null,
      })
      // Publish, not setState: this is what makes End Shift appear the moment
      // the drawer is registered, instead of only after a reload.
      publish(next)
      // ...and then re-read /current, because the OPEN response does not carry
      // previous_open_shift. Publishing it alone would leave the shared state
      // saying "the server did not say" about an earlier shift that is still
      // open, and the carry-over close would disappear for the rest of the day.
      window.dispatchEvent(new Event(SHIFT_STATE_CHANGED_EVENT))
      // The toast carries the moment that was actually STAMPED, not the one
      // this screen predicted a second ago: the gate unmounts on success, so
      // this is the only confirmation the employee gets of what was written.
      const openedAt = next.shift?.opened_at ? ` ${fmtDateTime24(next.shift.opened_at)}` : ''
      notify(next.already_registered
        ? `${t('shift_already_registered')}${openedAt}`
        : `${t('shift_registered')}${openedAt}`)
    } catch (e) {
      // This tab did not know its own earlier day was still open: the Worker names the row, and its close form is shown here.
      const refused = e as { code?: string; previous_open_shift?: Shift | null; previous_open_close_before?: string | null }
      if (refused?.code === 'close_previous_shift_first' && refused.previous_open_shift) {
        setRefusedOpen({ row: { ...refused.previous_open_shift, must_close: true }, closeBefore: refused.previous_open_close_before ?? null })
        return
      }
      notify(e instanceof Error ? e.message : t('shift_register_failed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  const needsRegistration = state?.needs_registration === true
  const now = useWallClock(needsRegistration)
  // N7: a till still pointed at a retired branch is told so, and how to go on.
  const [retiredDismissed, setRetiredDismissed] = useState<string | null>(null)
  const retired = retiredBranchNotice(state, { canSwitch: !!onSwitchBranch, dismissedKey: retiredDismissed })
  const fill = (key: string) => t(key).replace('{branch}', retired?.branch ?? '').replace('{successor}', retired?.successor ?? '')

  return (
    <>
      {children}
      {active ? (
      <>
      {retired && (
        <Modal
          title={t('shift_branch_closed_title')}
          size="sm"
          // Settable aside only while the cashier still has a drawer to end
          // there; otherwise the till cannot sell, so it stays until they act.
          onClose={() => { if (retired.mode === 'open_shift') setRetiredDismissed(retired.key) }}
          closeAffordance={retired.mode === 'open_shift' ? 'visible' : 'omitted'}
          unsavedChanges={{ dirty: false }}
        >
          <div className="space-y-3">
            <p role="status" className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
              <Sentences text={fill(retired.mode === 'open_shift' ? 'shift_branch_closed_open_shift'
                : retired.mode === 'switch' ? 'shift_branch_closed_switch_hint' : 'shift_branch_closed_reload_hint')} />
            </p>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {retired.mode === 'open_shift' ? (
                <button type="button" className={DENSE_BUTTON} onClick={() => setRetiredDismissed(retired.key)}>{t('dismiss')}</button>
              ) : null}
              {retired.mode === 'switch' && retired.successorId != null ? (
                <button type="button" className={DENSE_BUTTON} onClick={() => onSwitchBranch?.(retired.successorId as number)}>
                  <ArrowRightLeft className="mr-1 inline h-3.5 w-3.5" aria-hidden="true" />{fill('shift_branch_switch')}
                </button>
              ) : null}
              {retired.mode !== 'open_shift' ? (
                <button type="button" className={retired.mode === 'reload' ? DENSE_BUTTON : DENSE_STEP_BUTTON} onClick={() => window.location.reload()}>
                  <RefreshCw className="mr-1 inline h-3.5 w-3.5" aria-hidden="true" />{t('shift_branch_reload')}
                </button>
              ) : null}
            </div>
          </div>
        </Modal>
      )}
      {mustCloseRow && (
        <Modal
          title={t('shift_must_close_title').replace('{date}', fmtDateOnly(mustCloseRow.business_date))}
          size="sm"
          onClose={() => { /* intentionally not dismissible: the opener closes its own earlier shift first */ }}
          closeAffordance="omitted"
          unsavedChanges={{ dirty: carryForm.dirty }}
        >
          <div className="space-y-3">
            <CarryOverIntro shift={mustCloseRow} closeBefore={mustClose?.closeBefore} mustClose />
            <CarryOverCloseFields
              form={carryForm} mustClose
              secondary={(
                <>
                  {leavePage ? (
                    <button type="button" disabled={carryForm.busy} onClick={() => navigateTo?.(leavePage)} className={DENSE_STEP_BUTTON}>
                      {t('shift_must_close_leave')}
                    </button>
                  ) : null}
                  <button type="button" disabled={carryForm.busy} onClick={() => { void logout?.() }} className={DENSE_STEP_BUTTON}>
                    {t('logout')}
                  </button>
                </>
              )}
            />
          </div>
        </Modal>
      )}
      {needsRegistration && !mustCloseRow && (
        <Modal
          title={t('shift_register_title')}
          size="sm"
          onClose={() => { /* intentionally not dismissible -- see the file comment */ }}
          closeAffordance="omitted"
          unsavedChanges={{ dirty: floatUsd.trim() !== '' || floatKhr.trim() !== '' || note.trim() !== '' }}
        >
          <div className="space-y-3">
            <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
              <Sentences text={t('shift_register_hint')} />
            </p>

            {/* The shift's own clock, from first paint. A shift is a span
                between two moments, and this screen is where the first one is
                set -- showing the instant that is about to be stamped is what
                lets an employee opening the till at 08:02 notice a device
                whose clock says 23:40 BEFORE the whole day is filed under
                yesterday. */}
            <ShiftFactStrip facts={[
              { label: t('shift_starts_at'), value: fmtDateTime24(now) },
              branchName ? { label: t('branch'), value: branchName } : null,
            ]}
            />

            {/* Both currencies are stored separately and never converted.
                A blank stays unknown; an explicit 0 is a counted zero. */}
            <ShiftCountPair
              dense autoFocus disabled={busy}
              label={t('shift_opening_cash')} usdLabel={t('shift_float_usd')} khrLabel={t('shift_float_khr')}
              usd={floatUsd} khr={floatKhr} onUsd={setFloatUsd} onKhr={setFloatKhr}
            />

            <NoteFold note={note} onChange={setNote} disabled={busy} />

            {/* Save sits at the end of the panel, matching the standing
                buttons-at-the-bottom rule. There is no Cancel: the prompt is
                not dismissible. When Start cannot proceed, the row says why. */}
            <ShiftSubmitRow
              reason={savingGate.blocked ? savingGate.reason : startBlocker ? t(shiftCountBlockerKey(startBlocker)) : null}
              busy={busy} label={t('shift_start')} onClick={() => void submitOpen()}
              buttonClassName={DENSE_BUTTON}
              secondary={savingGate.blocked ? <CheckConnectionButton /> : undefined}
            />
          </div>
        </Modal>
      )}
      </>
      ) : null}
    </>
  )
}

/**
 * The manual End Shift control. Separate export so POS can place it in its own
 * header rather than having the gate decide layout.
 *
 * The TRIGGER renders nothing unless a shift is currently open, which is what
 * makes "end only once" visible in the UI as well as enforced in the statement:
 * once ended, there is no button to press a second time.
 *
 * The PANEL outlives that condition on purpose. A closed shift is a span --
 * opened at one moment, closed at another -- and the closing moment does not
 * exist until the server stamps it, so the only place it can be shown is on
 * the response to the close. When this component still unmounted itself the
 * instant `can_end` went false, that response was thrown away and the cashier
 * was left with a bare "Shift ended." toast: the open time leaked out through
 * the shift code and the close time was never displayed anywhere at all
 * (owner, 2026-09-04: "sales open and closing time... currently, it only shows
 * open time"). So the close keeps the panel up and turns it into the summary
 * of what was written -- before and after, side by side.
 */
export function EndShiftButton({ onEnded, branchId = null }: { onEnded?: () => void; branchId?: number | null }) {
  const { t, notify, fmtUSD, fmtKHR, user, settings } = useApp() as ShiftGateContext

  const { state } = useSharedShift(branchId, user?.id, settings?.shift_scope_mode)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [countedUsd, setCountedUsd] = useState('')
  const [countedKhr, setCountedKhr] = useState('')
  const [additionalUsd, setAdditionalUsd] = useState('')
  const [additionalKhr, setAdditionalKhr] = useState('')
  const [note, setNote] = useState('')
  // The row the server wrote, held for the summary. Set only after a close
  // that actually returned a shift, and it is what keeps the panel mounted
  // once `can_end` has gone false.
  const [closed, setClosed] = useState<Shift | null>(null)
  const [target, setTarget] = useState<Shift | null>(null)
  const [pending, setPending] = useState(false)
  // The earlier day's row, captured when the header's second button is
  // pressed. It gets its OWN panel and the shared carry-over form; this panel
  // is never relabelled into a close of a different shift on a different day.
  const [carryTarget, setCarryTarget] = useState<Shift | null>(null)

  const now = useWallClock(open && !closed)
  const receivedShift = closed || target || state?.shift || null
  const shift = shiftFiguresForViewer(receivedShift, user)
  const canCloseCurrent = state?.is_open === true && state.shift?.capabilities.can_close === true
  // The same earlier-day row the gate offers, for the case where TODAY is
  // already registered so the gate's prompt is gone. Offered whenever the
  // earlier row is still closable, today's shift open or not: a cashier who
  // chose "open today's shift instead" must still be able to reach it here.
  const carryOver = state?.previous_open_shift ?? null
  const canCloseCarryOver = carryOver?.capabilities.can_close === true
  // The shared form, seeded against the bound /current reported: the opening
  // of whichever segment follows the offered row -- today's when today is
  // next, the next STALE day's when another one is still open behind it.
  const carryForm = useCarryOverClose(carryTarget, state?.previous_open_close_before, () => { setCarryTarget(null); setOpen(false) })

  const endBlocker = closingCountInvalid(countedUsd) || closingCountInvalid(countedKhr)
    || closingCountInvalid(additionalUsd) || closingCountInvalid(additionalKhr) ? 'invalid' as const
    : shiftRielCountInvalid(countedKhr) || shiftRielCountInvalid(additionalKhr) ? 'riel_cash' as const : null
  const savingGate = useSavingGate()
  // Today's shift cannot end while an earlier day's drawer is still open behind it, and an employee can close neither
  // (they pick no time): say whose move it is instead of offering an End that can only fail.
  const earlierMustCloseFirst = carryOver != null && !isAdminControlUser(user)
  const endReason = savingGate.blocked ? savingGate.reason
    : earlierMustCloseFirst ? t(carryOver?.capabilities.can_close ? 'shift_earlier_close_first' : 'shift_earlier_admin_must_close_first')
    : endBlocker ? t(shiftCountBlockerKey(endBlocker)) : null

  const submitClose = async () => {
    if (busy || !target || earlierMustCloseFirst) return
    const counts = shiftClosingCounts(countedUsd, countedKhr)
    if (endBlocker) return
    if (savingGate.blocked) return notify(savingGate.reason, 'error')
    setBusy(true)
    try {
      // The live close sends NO closed_at: the server stamps its own clock,
      // so a till running seconds fast is never refused for it.
      const next = await closeShift({
        shiftId: target.id,
        expectedRevision: target.revision,
        actorId: user?.id ?? undefined,
        branchId,
        // The accounting transport accepts null as "not counted". Casts keep
        // this component compatible with the pre-integration type surface.
        closingCountedUsd: counts.usd as number,
        closingCountedKhr: counts.khr as number,
        additionalCashUsd: additionalUsd.trim() === '' ? null : Number(additionalUsd),
        additionalCashKhr: additionalKhr.trim() === '' ? null : Number(additionalKhr),
        closingNote: note.trim() || null,
      })
      setPending(false)
      // A continuation may already exist on another device. Refresh the
      // current segment separately; this receipt belongs only to target.
      window.dispatchEvent(new Event(SHIFT_STATE_CHANGED_EVENT))
      // Stay open on the summary. A shift with no row back (a shape the
      // transport permits but the route does not produce) has nothing to
      // summarise, so that one case closes as before rather than showing an
      // empty panel.
      if (next.shift) setClosed(next.shift)
      else setOpen(false)
      notify(next.already_closed
        ? t('shift_already_ended')
        : t('shift_ended'))
      onEnded?.()
    } catch (e) {
      setPending((e as { outcome?: string })?.outcome === 'unknown')
      if ((e as { outcome?: string })?.outcome === 'unknown') return // shared banner owns the unresolved warning
      notify(shiftCloseTimeRefusalText(e, t) ?? (e instanceof Error ? e.message : t('shift_end_failed')), 'error')
    } finally {
      setBusy(false)
    }
  }

  const dismiss = () => {
    if (busy) return
    setOpen(false)
    setClosed(null)
    setTarget(null)
    setCountedUsd('')
    setCountedKhr('')
    setAdditionalUsd('')
    setAdditionalKhr('')
    setNote('')
  }

  const beginClose = () => {
    if (!state?.shift || busy) return
    setTarget(state.shift)
    const saved = pendingShiftMutation(user?.id ?? undefined, state.shift.id)
    setPending(saved?.action === 'close')
    if (saved?.action === 'close') {
      const value = (key: string) => saved.body[key] == null ? '' : String(saved.body[key])
      setCountedUsd(value('closing_counted_usd')); setCountedKhr(value('closing_counted_khr'))
      setAdditionalUsd(value('additional_cash_usd')); setAdditionalKhr(value('additional_cash_khr'))
      setNote(value('closing_note'))
    }
    setOpen(true)
  }

  // The earlier day's row, in its own panel. Everything the close itself
  // needs -- the required closing moment and its seed, the retry replay, the
  // reasons -- lives in the shared form, so this is only "which shift".
  const beginCarryOverClose = () => {
    // Also blocked while the LIVE close is in flight: swapping panels
    // under it would hide a write nobody has heard back from.
    if (!carryOver || busy || carryForm.busy) return
    setCarryTarget(carryOver)
    setOpen(true)
  }

  const dismissCarryOver = () => {
    if (carryForm.busy) return
    setCarryTarget(null)
    setOpen(false)
  }

  // What the cashier has typed so far, preserving two blanks as unknown -- shown beside the
  // server's EXPECTED figure so the two are compared before the close is
  // written. The difference itself is NOT computed here: that is the server's
  // one reconciliation, and it appears on the summary once the close returns.
  // Riel first; the dollar half on every pair of this summary when the shift has any dollar figure, or once a dollar amount is typed (owner A72 + Q3).
  const showUsd = (!!shift && shiftHasUsd(shift)) || (!closed && shiftTypedHasUsd(countedUsd, additionalUsd))
  const typedCounts = shiftClosingCounts(countedUsd, countedKhr)
  const typedDrawer = endBlocker === 'invalid'
    ? '—'
    : shiftMoneyText(typedCounts, showUsd, fmtUSD, fmtKHR)
  const closedAdditional = closed ? shiftAdditionalCash(closed) : null

  // ---- EXPECTED, before the close is written -----------------------------
  //
  // The server's reconciliation is computed from the additional change
  // RECORDED on the shift, which on an open shift is not the amount the
  // cashier is typing into this form: they would put another 20,000 riel of
  // change into the drawer, type it here, and watch Expected stay where it
  // was -- then be told the till is 20,000 over.
  //
  // The formula is NOT reproduced here. It lives once, on the server
  // (cloudflare/src/lib/shiftReconciliation.ts: opening + additional + cash
  // sales - refunds - expenses - courier), and only the ONE term that changed
  // is adjusted: expected - recorded additional + typed additional. An
  // uncounted currency (null opening -> null expected) stays unknown rather
  // than turning into a number, and a blank field is 0 added, not a guess.
  const typedAdditional = shiftClosingCounts(additionalUsd, additionalKhr)
  const expectedNow = shiftExpectedWithTypedAdditional(shift?.reconciliation, typedAdditional)
  // The drawer breakdown printed above the form carries the same Expected
  // row, so it takes the same adjustment: one screen must never show two
  // different expected drawers. After the close the server's own figures are
  // final and are shown exactly as they came.
  const drawerBreakdown = !shift?.reconciliation ? null
    : closed ? shift.reconciliation
      : { ...shift.reconciliation,
        additional_cash: { usd: typedAdditional.usd ?? 0, khr: typedAdditional.khr ?? 0 },
        expected: expectedNow }

  // No open shift AND no summary to show: this control has nothing to do.
  if (!canCloseCurrent && !canCloseCarryOver && !closed && !open) return null

  return (
    <>
      {canCloseCurrent && (
        <button
          type="button" onClick={beginClose}
          className="rounded border px-3 py-1.5 text-sm font-medium"
          title={state.shift?.opened_at ? `${t('shift_opened_at')}: ${fmtDateTime24(state.shift.opened_at)}` : undefined}
        >
          {t('shift_end')}
        </button>
      )}
      {/* A SEPARATE control, never the same button relabelled: it closes a
          different shift, on a different day. Amber and dated, because two
          identically bordered buttons side by side are told apart only by a
          title attribute -- and a touch till has no hover to show one. */}
      {canCloseCarryOver && (
        <button
          type="button" onClick={beginCarryOverClose}
          className="whitespace-nowrap rounded border border-amber-500 px-3 py-1.5 text-sm font-medium leading-relaxed text-amber-700 dark:border-amber-400 dark:text-amber-200"
          title={`${t('shift_previous_open_title')} · ${t('shift_opened_at')}: ${fmtDateTime24(carryOver?.opened_at)}`}
        >
          {t('shift_action_close')} · {fmtDate(carryOver?.opened_at)}
        </button>
      )}
      {/* ...and its own small panel: one close affordance (the header X), the
          shared form, and none of the live close's summary. */}
      {open && carryTarget && (
        <Modal
          title={t('shift_previous_open_title')}
          size="sm"
          onClose={dismissCarryOver}
          closeDisabled={carryForm.busy}
          unsavedChanges={{ dirty: carryForm.dirty }}
        >
          <div className="space-y-3">
            <CarryOverIntro shift={carryTarget} closeBefore={state?.previous_open_close_before} />
            <CarryOverCloseFields form={carryForm} />
          </div>
        </Modal>
      )}
      {open && !carryTarget && (
        <Modal
          title={closed ? t('shift_summary_title') : t('shift_end')}
          size="sm"
          onClose={dismiss}
          closeDisabled={busy}
          // Once the close is written there is nothing unsaved left to lose,
          // so dismissing the summary must not raise a discard prompt.
          unsavedChanges={{ dirty: !closed && (countedUsd.trim() !== '' || countedKhr.trim() !== '' || additionalUsd.trim() !== '' || additionalKhr.trim() !== '' || note.trim() !== '') }}
        >
          <div className="space-y-3">
            <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
              <Sentences text={closed ? t('shift_summary_hint') : t('shift_end_hint')} />
            </p>

            {shift && (
              // The shift's two moments and the drawer it started with, from
              // first paint -- before the close as the times it WILL be filed
              // under, after the close as the times it WAS. The operator is
              // reconciling against the opening float, and making them
              // remember it invites a wrong count.
              <>
              <ShiftHeaderRow shift={shift} />
              <ShiftFactStrip facts={[
                { label: t('shift_opened_at'), value: fmtDateTime24(shift.opened_at) },
                // Before the close this is the clock, labelled as the moment
                // about to be stamped; after it, the moment that was.
                { label: closed ? t('shift_closed_at') : t('shift_ends_at'), value: fmtDateTime24(closed?.closed_at || now) },
                { label: closed ? t('shift_duration') : t('shift_open_for'), value: formatShiftDuration(shift.opened_at, parseServerTimestampMs(closed?.closed_at) || now, t) },
                { label: t('shift_opened_with'), value: shiftMoneyText({ usd: shift.opening_float_usd, khr: shift.opening_float_khr }, showUsd, fmtUSD, fmtKHR) },
                // The rest of the chain, in the order the drawer moved: the
                // extra change put in when the float ran out, then what was
                // counted out of it at the close -- on the same cell shape as
                // "Opened with" so the three are read as one comparison.
                // Always, once the close is written -- the SAME rule the report
                // rows and the Reports export use (shiftAdditionalCash; owner,
                // 13 Oct 2026: Opening -> Additional -> Closing, $0 included).
                // The (+) of an inflow only marks an amount: a shift that needed
                // no more change reads "0៛ · $0.00" (riel first, owner A72), not "+ 0៛ · $0.00".
                !!closedAdditional && { label: t('shift_recon_additional_cash'), value: `${closedAdditional.usd || closedAdditional.khr ? '+ ' : ''}${shiftMoneyText(closedAdditional, showUsd, fmtUSD, fmtKHR)}` },
                !!closed && { label: t('shift_counted_close'), value: shiftMoneyText({ usd: closed.closing_counted_usd, khr: closed.closing_counted_khr }, showUsd, fmtUSD, fmtKHR) },
                !!closed?.closing_note && { label: t('note'), value: closed.closing_note },
              ]}
              />
              </>
            )}

            {/* What the drawer SHOULD hold, from the server's one
                reconciliation -- before the close so the cashier counts
                against a number instead of guessing, and after it so the
                difference is stated rather than left to be worked out. */}
            {drawerBreakdown && (
              <div className="rounded-lg border border-black/10 px-3 py-2 dark:border-white/10">
                <ShiftCashBreakdown reconciliation={drawerBreakdown} showUsd={showUsd} />
              </div>
            )}

            {!closed && (
              <>
                {/* Opening float -> additional change used -> closing count,
                    the order the drawer actually moves in and the order the
                    cashier knows the figures: the extra change was put in and
                    spent before the final count is taken, so it is asked for
                    first and carries the focus. Neither figure changes the
                    other -- the server's one reconciliation reads both. */}
                <ShiftCountPair
                  dense autoFocus disabled={busy || pending}
                  label={t('shift_additional_cash')} {...shiftCashUsedLabels(t)}
                  hint={t('shift_additional_cash_hint')} hintDetail={t('shift_additional_cash_example')}
                  usd={additionalUsd} khr={additionalKhr} onUsd={setAdditionalUsd} onKhr={setAdditionalKhr}
                />
                <ShiftCountPair
                  dense disabled={busy || pending}
                  label={t('shift_counted_cash')} usdLabel={t('shift_counted_usd')} khrLabel={t('shift_counted_khr')}
                  hint={t('shift_registered_cash_hint')}
                  usd={countedUsd} khr={countedKhr} onUsd={setCountedUsd} onKhr={setCountedKhr}
                />
                {shift?.reconciliation && (
                  <ShiftFactStrip accent facts={[
                    { label: t('shift_drawer_total_typed'), value: typedDrawer },
                    { label: t('shift_recon_expected'), value: shiftMoneyText(expectedNow, showUsd, fmtUSD, fmtKHR) },
                  ]}
                  />
                )}
                <NoteFold note={note} onChange={setNote} disabled={busy || pending} />
              </>
            )}

            {!closed && (
              // One close affordance on this modal: the header X. The footer
              // carries only the button that writes, so "end the shift" and
              // "put this away" can never be confused for one another. When
              // End cannot proceed, the same row says why.
              <ShiftSubmitRow
                reason={endReason}
                busy={busy} label={pending ? t('retry') : t('shift_end')} onClick={() => void submitClose()}
                buttonClassName={DENSE_BUTTON}
                secondary={savingGate.blocked ? <CheckConnectionButton /> : undefined}
              />
            )}
          </div>
        </Modal>
      )}
    </>
  )
}
