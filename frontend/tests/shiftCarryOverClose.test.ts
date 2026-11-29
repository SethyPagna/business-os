// Closing a shift that was left OPEN on an earlier business day, from POS.
//
// The defect: the non-dismissible registration modal covers POS on the new
// day, and GET /api/shifts/current only ever described TODAY -- so an earlier
// drawer could not be closed from the till at all. The cashier's only options
// were to open a second shift on top of it, or to find an admin.
//
// The Worker now answers /current with one additive field,
// `previous_open_shift` (the OLDEST still-open earlier row first: a later
// segment cannot be closed while an earlier one is open), and this file pins
// the POS half of the contract:
//
//   1. `undefined` means "the server did not say" (an older Worker, or a
//      WRITE response, which never carries the field) and must render
//      nothing. Only `?? null` reads that way.
//   2. The carry-over close lives INSIDE the one non-dismissible registration
//      modal, as its first step -- not in a second overlay, and not behind a
//      control that would double as a way out of the daily prompt. Both of
//      its states (closable, and locked to another account) offer the step
//      switch, so neither traps the cashier on a shift they cannot close.
//   3. The carry-over close ALWAYS sends an explicit closed_at, because the
//      Worker refuses a close stamped after the NEXT segment's opening
//      ("Closing time overlaps the next shift segment.", 409). The LIVE close
//      still sends none -- that is the ae45e101 clock-skew fix, and neither
//      path may acquire the other's rule.
//   4. A write response cannot refill `previous_open_shift`, so every write
//      re-reads /current through SHIFT_STATE_CHANGED_EVENT.
//
// And, since the fold, the four rules the two copies of this form disagreed
// on while there were two of them:
//
//   5. ONE form: one closeShiftById call site, one closing-time field, one
//      component rendered by both entry points.
//   6. The prefill is min(now, THE BOUND - 60 s), clamped up to the offered
//      row's own opening. The rule itself lives in shiftTransport.ts
//      (carryOverCloseSeedMs) because the Shifts popup's close form seeds
//      through the very same function; this file pins it there, and pins the
//      gate to CALL it rather than keep a copy. The bound here is
//      `previous_open_close_before` from
//      /current -- the opening of whatever segment follows the offered row,
//      which with two stale days is the NEXT STALE DAY and not today's shift.
//      Seeded from the bare clock the header's default press could only ever
//      409; seeded from today's opening it 409'd on every drain but the last;
//      unclamped it could fall before the row's own opening and 400.
//   7. Both entry points honour the pendingShiftMutation replay contract: an
//      unacknowledged close shows its own frozen body, offers Retry, and is
//      left to the shared unresolved banner rather than a red toast.
//   8. The header control is visibly a DIFFERENT action from End shift --
//      amber, and labelled with the day it closes. A touch till has no hover,
//      so a title attribute is not a distinction.
//
// Source-shape assertions, like the rest of the shift gate suite -- but every
// positive pin is DISCRIMINATING: it is re-run against a mutated copy of the
// same source held in a temp string, and the run fails if the mutant passes.
// A pin that cannot fail proves nothing about the code it claims to hold.
//
// Run: node tests/shiftCarryOverClose.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p: string) => fs.readFileSync(path.join(here, '..', p), 'utf8')

const gate = read('src/components/pos/ShiftGate.tsx')
const transport = read('src/api/shiftTransport.ts')
const lateCloseSource = read('src/components/shifts/shiftLateClose.ts')
const en = JSON.parse(read('src/lang/en.json')) as Record<string, string>
const km = JSON.parse(read('src/lang/km.json')) as Record<string, string>

/** The source between two markers, or '' when either marker is absent. */
function between(source: string, from: string, to: string): string {
  const start = source.indexOf(from)
  if (start < 0) return ''
  const end = source.indexOf(to, start + from.length)
  return end < 0 ? '' : source.slice(start, end)
}

// The regions the rules live in. Recomputed from whatever source is passed,
// so a mutant is sliced the same way the real file is.
// The seed rule is transport-side now (one definition, two forms); every
// other region below is still sliced out of the gate.
const carrySeed = (t: string) => between(t, 'export function carryOverCloseSeedMs', 'export function shiftLocalDateTimeToIso')
const carryHook = (g: string) => between(g, 'function useCarryOverClose', 'function CarryOverIntro')
const carryFields = (g: string) => between(g, 'function CarryOverCloseFields', 'export default function ShiftGate')
const openSubmit = (g: string) => between(g, 'const submitOpen', 'const needsRegistration')
const closeSubmit = (g: string) => between(g, 'const submitClose', 'const dismiss')
const liveCloseCall = (g: string) => between(closeSubmit(g), 'await closeShift(', 'setPending(false)')
const carryOverStep = (g: string) => between(g, '{mustCloseRow && (', '{needsRegistration && !mustCloseRow && (')
const carryOverPanel = (g: string) => between(g, '{open && carryTarget && (', '{open && !carryTarget && (')
const endBody = (g: string) => g.slice(g.indexOf('export function EndShiftButton'))

type Source = { gate: string; transport: string }
type Pin = {
  label: string
  holds: (source: Source) => boolean
  /** The smallest edit that breaks the rule. The pin MUST reject it. */
  mutate: (source: Source) => Source
}

/** Rewrite ONE region of the gate, failing loudly if the target text moved. */
function editRegion(source: Source, region: (g: string) => string, find: string, replace: string): Source {
  const slice = region(source.gate)
  assert.ok(slice.length > 100, 'the negative control could not locate its region in ShiftGate.tsx')
  assert.ok(slice.includes(find), `the negative control's target text is gone: ${find}`)
  return { ...source, gate: source.gate.replace(slice, slice.replace(find, replace)) }
}

/** The same, for a region of the TRANSPORT. */
function editTransportRegion(source: Source, region: (t: string) => string, find: string, replace: string): Source {
  const slice = region(source.transport)
  assert.ok(slice.length > 100, 'the negative control could not locate its region in shiftTransport.ts')
  assert.ok(slice.includes(find), `the negative control's target text is gone: ${find}`)
  return { ...source, transport: source.transport.replace(slice, slice.replace(find, replace)) }
}

/** Rewrite the first occurrence anywhere in the gate. */
function editGate(source: Source, find: string, replace: string): Source {
  assert.ok(source.gate.includes(find), `the negative control's target text is gone: ${find}`)
  return { ...source, gate: source.gate.replace(find, replace) }
}

const pins: Pin[] = [
  // ---- 1. the field, and how it is read ----------------------------------
  {
    label: 'ShiftState declares previous_open_shift as an OPTIONAL nullable shift',
    holds: ({ transport: t }) => /previous_open_shift\?: Shift \| null/.test(t),
    mutate: (source) => ({ ...source, transport: source.transport.replace('previous_open_shift?: Shift | null', 'previous_open_shift: Shift | null') }),
  },
  {
    label: 'and its sibling bound previous_open_close_before, optional and nullable for the same reason',
    holds: ({ transport: t }) => /previous_open_close_before\?: string \| null/.test(t),
    mutate: (source) => ({ ...source, transport: source.transport.replace('previous_open_close_before?: string | null', 'previous_open_close_before: string') }),
  },
  {
    label: 'both POS consumers read it as `state?.previous_open_shift ?? null`, so "not stated" renders nothing',
    holds: ({ gate: g }) => /const offered = state\?\.previous_open_shift \?\? null/.test(g) && /const carryOver = state\?\.previous_open_shift \?\? null/.test(g),
    mutate: (source) => editGate(source, 'const offered = state?.previous_open_shift ?? null', 'const offered = state?.previous_open_shift as Shift'),
  },

  // ---- 2. the opener's own modal (owner, 29 Nov 2026), no step of the registration prompt -------------------
  {
    label: 'the opener\'s carry-over is a modal of its own, NOT dismissible, ahead of the registration modal -- no step of it',
    holds: ({ gate: g }) => {
      const step = carryOverStep(g)
      return /closeAffordance="omitted"/.test(step) && /<CarryOverCloseFields/.test(step) && !/registerStep/.test(g)
        && g.indexOf('{mustCloseRow && (') > 0 && g.indexOf('{mustCloseRow && (') < g.indexOf('{needsRegistration && !mustCloseRow && (')
    },
    mutate: (source) => editRegion(source, carryOverStep, 'closeAffordance="omitted"', 'closeAffordance="visible"'),
  },
  {
    label: 'only an account whose own row carries must_close is blocked; it keeps a way out of POS and never skips the close',
    holds: ({ gate: g }) => {
      const step = carryOverStep(g)
      return /offered\?\.must_close === true/.test(g) && /navigateTo\?\.\('dashboard'\)/.test(step) && /logout\?\.\(\)/.test(step) && !/instead/i.test(step)
    },
    mutate: (source) => editGate(source, "navigateTo?.('dashboard')", 'undefined'),
  },

  // ---- 3. ONE form, not one per entry point ------------------------------
  {
    label: 'the carry-over close is ONE call site -- not a second copy of the same seven-field body',
    holds: ({ gate: g }) => (g.match(/closeShiftById\(/g) || []).length === 1,
    mutate: (source) => editGate(source,
      'const result = await closeShiftById(shift.id, {',
      'const result = await (pending ? closeShiftById(shift.id, {} as never) : null) ?? await closeShiftById(shift.id, {'),
  },
  {
    label: 'and ONE closing-time field, inside that one form',
    holds: ({ gate: g }) => (g.match(/<TimeEntryInput/g) || []).length === 1
      && /<LateCloseFields/.test(carryFields(g)),
    mutate: (source) => editGate(source, '<TimeEntryInput', '<TimeEntryInput /><TimeEntryInput'),
  },
  {
    label: 'both entry points render that one component: the prompt step and the POS header panel',
    holds: ({ gate: g }) => (g.match(/<CarryOverCloseFields/g) || []).length === 2
      && /<CarryOverCloseFields/.test(carryOverStep(g)) && /<CarryOverCloseFields/.test(carryOverPanel(g)),
    mutate: (source) => editGate(source, '<CarryOverCloseFields form={carryForm} />', '<div />'),
  },

  // ---- 4. the two closes keep their two different rules -------------------
  {
    label: 'the carry-over close goes through closeShiftById with the picked time (none for the default 23:59) and the reason',
    holds: ({ gate: g }) => /closeShiftById\([\s\S]{0,600}?closedAt: draft\.time === LATE_CLOSE_DEFAULT_TIME \? undefined : lateCloseIsoForTime\(businessDate, draft\.time\) \?\? undefined,\s+reason: lateReason\(draft\.reason\)/.test(carryHook(g)),
    mutate: (source) => editGate(source, 'closedAt: draft.time === LATE_CLOSE_DEFAULT_TIME ? undefined : lateCloseIsoForTime(businessDate, draft.time) ?? undefined,', 'closedAt: new Date().toISOString(),'),
  },
  {
    label: 'and it never calls the live closeShift()',
    holds: ({ gate: g }) => {
      const hook = carryHook(g)
      return hook.length > 200 && !/\bcloseShift\(/.test(hook)
    },
    mutate: (source) => editRegion(source, carryHook, 'await closeShiftById(shift.id, {', 'await closeShift({'),
  },
  {
    label: 'the live close still sends NO closing time -- the server stamps its own clock',
    holds: ({ gate: g }) => {
      const live = liveCloseCall(g)
      return /closeShift\(\{/.test(live) && !/closed_?[Aa]t/.test(live)
    },
    mutate: (source) => editRegion(source, liveCloseCall, 'shiftId: target.id,', 'shiftId: target.id, closedAt: shiftLocalDateTimeToIso(closedAt),'),
  },
  {
    label: 'and the live End Shift path carries no carry-over branch at all',
    holds: ({ gate: g }) => !/carryOverMode/.test(g),
    mutate: (source) => editGate(source, 'const next = await closeShift({',
      'const next = carryOverMode ? await closeShiftById(target.id, {} as never) : await closeShift({'),
  },

  // ---- 5. the prefilled closing moment the Worker will actually accept ----
  {
    label: "the prefill is a minute before the SERVER-STATED bound, never a bare clock reading",
    holds: ({ transport: t }) => {
      const seed = carrySeed(t)
      return /parseServerTimestampMs\(closeBefore\)/.test(seed)
        && /Math\.min\(nowMs, boundMs - 60_000\)/.test(seed)
        && /: nowMs/.test(seed)
    },
    mutate: (source) => editTransportRegion(source, carrySeed,
      'Number.isFinite(boundMs) ? Math.min(nowMs, boundMs - 60_000) : nowMs', 'nowMs'),
  },
  {
    label: "and it is clamped up to the row's OWN opening, on the whole minute the field can hold",
    holds: ({ transport: t }) => {
      const seed = carrySeed(t)
      return /parseServerTimestampMs\(ownOpenedAt\)/.test(seed)
        && /Math\.max\(seedMs, Math\.ceil\(ownMs \/ 60_000\) \* 60_000\)/.test(seed)
    },
    mutate: (source) => editTransportRegion(source, carrySeed,
      'Number.isFinite(ownMs) ? Math.max(seedMs, Math.ceil(ownMs / 60_000) * 60_000) : seedMs', 'seedMs'),
  },
  {
    label: "the form seeds the end of the shift's own day (23:59), or a minute before a same-day next opening, never the clock",
    holds: ({ gate: g }) => /: body != null \? LATE_CLOSE_DEFAULT_TIME : lateCloseDefaultTime\(businessDate, closeBefore, ownOpenedAt\),/.test(carryHook(g))
      && /const LATE_CLOSE_DEFAULT_TIME = '23:59'/.test(lateCloseSource),
    mutate: (source) => editRegion(source, carryHook, 'lateCloseDefaultTime(businessDate, closeBefore, ownOpenedAt),', 'shiftLocalDateTimeFromMs(Date.now()).slice(11, 16),'),
  },
  {
    label: 'and BOTH entry points hand it the bound the WORKER computed, never today\'s opening',
    holds: ({ gate: g }) => /useCarryOverClose\(mustCloseRow, mustClose\?\.closeBefore,/.test(g) && /closeBefore: state\?\.previous_open_close_before \?\? null/.test(g)
      && /useCarryOverClose\(carryTarget, state\?\.previous_open_close_before,/.test(g)
      && !/useCarryOverClose\([A-Za-z]+, state\?\.shift\?\.opened_at,/.test(g),
    mutate: (source) => editGate(source, 'useCarryOverClose(carryTarget, state?.previous_open_close_before,', 'useCarryOverClose(carryTarget, state?.shift?.opened_at,'),
  },
  {
    label: 'the bound is also SHOWN, beside the row it binds, in the strip both entry points render',
    holds: ({ gate: g }) => {
      const intro = between(g, 'function CarryOverIntro', 'function CarryOverCloseFields')
      return /closeBefore/.test(intro)
        && /t\('shift_previous_open_close_before'\), value: fmtDateTime24\(closeBefore\)/.test(intro)
        && (g.match(/<CarryOverIntro shift=\{[A-Za-z]+\} closeBefore=\{(?:state\?\.previous_open_close_before|mustClose\?\.closeBefore)\}/g) || []).length === 2
    },
    mutate: (source) => editGate(source,
      "!!closeBefore && { label: t('shift_previous_open_close_before'), value: fmtDateTime24(closeBefore) },", ''),
  },
  {
    label: 'and so is the account that opened the row -- the username, in the one header row every shift header shares',
    holds: ({ gate: g }) => {
      const intro = between(g, 'function CarryOverIntro', 'function CarryOverCloseFields')
      return /<ShiftHeaderRow shift=\{shift\} \/>/.test(intro)
    },
    mutate: (source) => editGate(source,
      '<ShiftHeaderRow shift={shift} />', ''),
  },

  // ---- 6. the retry-replay contract, on this form too --------------------
  {
    label: 'an unacknowledged close is replayed from its frozen body, never from a fresh prefill',
    holds: ({ gate: g }) => {
      const hook = carryHook(g)
      return /const saved = pendingShiftMutation\(actorId, shiftId\)/.test(hook)
        && /saved\?\.action === 'close' \? saved\.body : null/.test(hook)
        && /setPending\(body != null\)/.test(hook)
    },
    mutate: (source) => editRegion(source, carryHook, 'const saved = pendingShiftMutation(actorId, shiftId)', 'const saved = null'),
  },
  {
    label: 'an unresolved outcome defers to the shared banner instead of a red error toast',
    holds: ({ gate: g }) => {
      const hook = carryHook(g)
      return /setPending\(\(e as \{ outcome\?: string \}\)\?\.outcome === 'unknown'\)/.test(hook)
        && /if \(\(e as \{ outcome\?: string \}\)\?\.outcome === 'unknown'\) return/.test(hook)
    },
    mutate: (source) => editRegion(source, carryHook,
      "if ((e as { outcome?: string })?.outcome === 'unknown') return", '/* reported as an error instead */'),
  },
  {
    label: 'the button says Retry while it is unresolved, and the fields stay frozen on what will be sent',
    holds: ({ gate: g }) => {
      const fields = carryFields(g)
      return /const frozen = form\.busy \|\| form\.pending/.test(fields)
        && /label=\{form\.pending \? t\('retry'\) : t\('shift_action_close'\)\}/.test(fields)
        && (fields.match(/disabled=\{frozen\}/g) || []).length >= 4
    },
    mutate: (source) => editRegion(source, carryFields,
      "label={form.pending ? t('retry') : t('shift_action_close')}", "label={t('shift_action_close')}"),
  },
  {
    label: "a real failure still reaches the cashier verbatim -- it is the Worker's sentence that names the time",
    holds: ({ gate: g }) => /const refusal = shiftCloseTimeRefusalText\(e, t\) \?\? \(e instanceof Error \? e\.message : t\('shift_end_failed'\)\)\s+setFailure\(refusal\)\s+notify\(refusal, 'error'\)/.test(carryHook(g)),
    mutate: (source) => editRegion(source, carryHook,
      "const refusal = shiftCloseTimeRefusalText(e, t) ?? (e instanceof Error ? e.message : t('shift_end_failed'))", "const refusal = t('shift_end_failed')"),
  },

  // ---- 7. the already-registered case ------------------------------------
  {
    label: 'the second control is gated on the server capability, never on the row merely existing',
    holds: ({ gate: g }) => /const canCloseCarryOver = carryOver\?\.capabilities\.can_close === true/.test(g),
    mutate: (source) => editGate(source,
      'const canCloseCarryOver = carryOver?.capabilities.can_close === true',
      'const canCloseCarryOver = carryOver != null'),
  },
  {
    label: 'and the early return clears it, so an already-registered day still offers the earlier close',
    holds: ({ gate: g }) => /if \(!canCloseCurrent && !canCloseCarryOver && !closed && !open\) return null/.test(g),
    mutate: (source) => editGate(source,
      'if (!canCloseCurrent && !canCloseCarryOver && !closed && !open) return null',
      'if (!canCloseCurrent && !closed && !open) return null'),
  },
  {
    label: 'the header control is visibly a different action: amber, and labelled with the day it closes',
    holds: ({ gate: g }) => {
      const end = endBody(g)
      return /border-amber-500/.test(end)
        && /\{t\('shift_action_close'\)\} · \{fmtDate\(carryOver\?\.opened_at\)\}/.test(end)
    },
    mutate: (source) => editGate(source,
      "{t('shift_action_close')} · {fmtDate(carryOver?.opened_at)}", "{t('shift_action_close')}"),
  },
  {
    label: 'its panel is a modal with ONE close affordance (the header X) and the unsaved-work guard wired',
    holds: ({ gate: g }) => {
      const panel = carryOverPanel(g)
      return /onClose=\{dismissCarryOver\}/.test(panel)
        && /closeDisabled=\{carryForm\.busy\}/.test(panel)
        && /unsavedChanges=\{\{ dirty: carryForm\.dirty \}\}/.test(panel)
        && !/<button/.test(panel)
    },
    mutate: (source) => editRegion(source, carryOverPanel, '<CarryOverCloseFields form={carryForm} />',
      '<CarryOverCloseFields form={carryForm} /><button type="button" onClick={dismissCarryOver}>close</button>'),
  },

  // ---- 8. every write re-reads /current ----------------------------------
  {
    label: 'a successful open re-reads /current, because the open response cannot carry previous_open_shift',
    holds: ({ gate: g }) => {
      const open = openSubmit(g)
      return /publish\(next\)/.test(open) && /window\.dispatchEvent\(new Event\(SHIFT_STATE_CHANGED_EVENT\)\)/.test(open)
    },
    mutate: (source) => editRegion(source, openSubmit, 'window.dispatchEvent(new Event(SHIFT_STATE_CHANGED_EVENT))', '/* no refresh */'),
  },
  {
    label: 'and so does a successful carry-over close -- a still-older row may surface behind it',
    holds: ({ gate: g }) => {
      const hook = carryHook(g)
      return /window\.dispatchEvent\(new Event\(SHIFT_STATE_CHANGED_EVENT\)\)/.test(hook) && /onClosed\(\)/.test(hook)
    },
    mutate: (source) => editRegion(source, carryHook, 'window.dispatchEvent(new Event(SHIFT_STATE_CHANGED_EVENT))', '/* no refresh */'),
  },
  {
    label: 'which hides the closed row, asks the Worker what follows (the next own stale row, else the opening prompt), and closes the header panel',
    holds: ({ gate: g }) => /setClosedHere\(\(ids\) => \[\.\.\.ids, mustCloseRow\.id\]\)[\s\S]{0,400}?void refresh\(\)/.test(g)
      && /useCarryOverClose\(carryTarget, state\?\.previous_open_close_before, \(\) => \{ setCarryTarget\(null\); setOpen\(false\) \}\)/.test(g),
    mutate: (source) => editGate(source, 'setClosedHere((ids) => [...ids, mustCloseRow.id])', ''),
  },
]

let checks = 0
const real: Source = { gate, transport }

for (const pin of pins) {
  assert.ok(pin.holds(real), `ShiftGate/shiftTransport does not satisfy: ${pin.label}`)
  // The negative control: the same pin, on a copy of the source with the rule
  // broken. A pin that still passes here is measuring nothing.
  assert.equal(pin.holds(pin.mutate(real)), false,
    `NOT DISCRIMINATING -- the mutated source also passes: ${pin.label}`)
  checks += 2
  console.log(`  ok - ${pin.label}`)
}

// ---- 9. both packs, six keys, real Khmer ---------------------------------
for (const key of ['shift_previous_open_title', 'shift_previous_open_hint', 'shift_must_close_title', 'shift_must_close_ask_admin',
  'shift_must_close_leave', 'shift_previous_open_close_before', 'shift_opened_by']) {
  assert.ok(typeof en[key] === 'string' && en[key].trim().length > 0, `en.json is missing ${key}`)
  assert.ok(typeof km[key] === 'string' && km[key].trim().length > 0, `km.json is missing ${key}`)
  assert.notEqual(km[key], en[key], `km.json falls back to the English string for ${key}`)
  assert.match(km[key], /[ក-៿]/, `km.json carries no Khmer script for ${key}`)
  assert.match(gate + read('src/components/shifts/ShiftHeaderRow.tsx'), new RegExp(`t\\('${key}'\\)`), `${key} is in the packs but nothing renders it`)
  checks += 5
  console.log(`  ok - ${key} is written in both packs and rendered`)
}
// The prompt only ever shows a row left open on an EARLIER day, so its hint states the late-close rule (close at a time on that
// day, and say why). The old "earlier than the next shift that was opened after it" rule no longer applies to this prompt and is
// pinned out, so it cannot come back.
assert.match(en.shift_previous_open_hint, /left open on an earlier day/)
assert.match(en.shift_previous_open_hint, /Close it at a time on that day and say why/)
assert.doesNotMatch(en.shift_previous_open_hint, /earlier than the next shift|next shift that was opened|nothing closes it automatically/)
assert.doesNotMatch(km.shift_previous_open_hint, /ថ្ងៃនេះ/) // "today", the instant the rule is NOT about
checks += 4
console.log('  ok - the hint states the late-close rule, in both packs')
// The closing-time label names the shift's own day (dd/mm/yyyy) on both late forms; the wording of the two refusals is the Worker's sentence.
const dayLabels = await import('../src/components/shifts/shiftLateClose.ts')
assert.equal(en.shift_late_time, 'Closing time on {date}')
assert.ok(km.shift_late_time.includes('{date}'), 'the Khmer label carries the day too')
assert.equal(typeof (dayLabels as Record<string, unknown>).lateCloseDayLabel, 'undefined', 'the day label is fmtDateOnly, not a second formatter')
assert.ok(gate.includes('fmtDateOnly(day)'), 'the POS time label names the day through fmtDateOnly')
assert.ok(gate.includes('time={form.draft.time} day={form.day}'), "the POS form passes the shift's day to the time label")
assert.ok(read('src/components/shifts/ShiftHistoryModal.tsx').includes("day={selected?.business_date ?? ''}"), "the Shifts popup late form passes the shift's day too")
assert.equal(en.shift_late_close_not_permitted, 'Only the cashier who opened it, an administrator, or someone allowed can close it.', "the Worker's 403 sentence")
assert.match(km.shift_late_close_not_permitted, /[ក-៿]/, 'the same meaning in Khmer')
checks += 8

// ---- 10. EXECUTED: the two rules a spelling check cannot prove ------------
//
// The seed and the replay are behaviour, not text. Both are run here against
// the real component: the header's carry-over button is pressed and the form
// it opens is read back, once with no pending request and once with an
// unacknowledged close in storage. The seed check carries its own negative
// control -- the same harness on a copy of the source that seeds from the
// bare clock, which must produce a moment the Worker would refuse.
type RenderNode = { type: unknown; props: Record<string, any> }
const oldWindow = globalThis.window
globalThis.window = Object.assign(new EventTarget(), {
  setInterval: () => 1, clearInterval: () => {},
  localStorage: undefined, sessionStorage: undefined,
}) as unknown as Window & typeof globalThis
const transportModule = await import('../src/api/shiftTransport.ts')
const shiftCountRules = await import('../src/components/shifts/shiftCountRules.ts') // the riel rule ShiftGate / ShiftHistoryModal ask
const shiftLateClose = await import('../src/components/shifts/shiftLateClose.ts')

// THREE segments, which is the shape the old seed got wrong: two days left
// open plus today. The offered row is the OLDEST, and the bound the Worker
// compares it against is the SECOND stale day's opening -- not today's. Both
// bounds are well in the past, so min(now, bound - 60 s) is the bound side of
// the comparison whatever the clock says when this file is run.
const TODAY_OPENED_AT = '2026-09-01T02:00:00.000Z'
const NEXT_STALE_OPENED_AT = '2026-08-31T01:30:00.000Z'
const EARLIER_OPENED_AT = '2026-08-30T01:00:00.000Z'
const previousOpenShift = {
  id: 60, revision: 1, business_date: '2026-08-30', shift_code: 'S-20260830-0800', opened_at: EARLIER_OPENED_AT,
  user_name: 'sopheak', opening_float_usd: 20, opening_float_khr: 40_000,
  capabilities: { can_close: true },
}
const currentShift = {
  shift: { id: 71, revision: 3, opened_at: TODAY_OPENED_AT, capabilities: { can_close: true } },
  is_open: true, needs_registration: false, can_end: true,
  previous_open_shift: previousOpenShift,
  previous_open_close_before: NEXT_STALE_OPENED_AT,
}

type SeedRule = (closeBefore: string | null | undefined, ownOpenedAt: string | null | undefined, nowMs: number) => number
function openCarryOverPanel(source: string, saved: unknown, shiftState: object = currentShift, seedRule?: SeedRule) {
  const slots: any[] = []
  let cursor = 0
  const effectQueue: Array<() => void> = []
  const hooks = {
    useState(initial: any) {
      const slot = cursor++
      if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? initial() : initial
      return [slots[slot], (value: any) => { slots[slot] = typeof value === 'function' ? value(slots[slot]) : value }]
    },
    useEffect(effect: () => void, deps: any[]) {
      const slot = cursor++
      if (!slots[slot] || deps.some((value, i) => !Object.is(value, slots[slot].deps[i]))) {
        effectQueue.push(() => { slots[slot]?.cleanup?.(); slots[slot] = { deps, cleanup: effect() } })
      }
    },
    useCallback(callback: any, deps: any[]) {
      const slot = cursor++
      if (!slots[slot] || deps.some((value, i) => !Object.is(value, slots[slot].deps[i]))) slots[slot] = { callback, deps }
      return slots[slot].callback
    },
    useRef(initial: any) { const slot = cursor++; return slots[slot] ||= { current: initial } },
  }
  const TimeMarker = () => null
  const PairMarker = () => null
  const SubmitMarker = () => null
  const notices: any[] = []
  let closeCall: any = null
  let resolveClose: (value: any) => void = () => {}
  const jsx = (type: unknown, props: Record<string, any>) => ({ type, props })
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText
  const module: any = { exports: {} }
  new Function('require', 'module', 'exports', compiled)((name: string) => {
    if (name === 'react') return hooks
    if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'fragment' }
    if (name.includes('actorReadScope')) return {
      actorReadStorageKey: (key: string) => key,
      captureActorReadScope: () => ({ scope: 'shifts' }),
      isActorReadScopeCurrent: () => true,
    }
    // The carry-over form with a closing-time field is the administrator's; an employee's has none (shiftTimesMounted.test.ts).
    if (name.includes('permissions')) return { isAdminControlUser: () => true }
    if (name.includes('useSavingGate')) return { useSavingGate: () => ({ blocked: false, reason: '' }) }
    if (name.includes('shared/Modal')) return { default: () => null }
    if (name.includes('AppContext')) return { useApp: () => ({ t: (key: string) => key, notify: (...args: any[]) => notices.push(args), user: { id: 4 }, settings: {}, fmtUSD: String, fmtKHR: String }) }
    if (name.includes('formatters')) return { fmtDate: String, fmtDateOnly: String, fmtDateTime24: String, parseServerTimestampMs: Date.parse }
    if (name.includes('DateEntryInput')) return { TimeEntryInput: TimeMarker }
    if (name.includes('ShiftHeaderRow')) return { default: function ShiftHeaderRow() { return null } }
    if (name.includes('ShiftCountFields')) return { default: PairMarker, ShiftSubmitRow: SubmitMarker, shiftCashUsedLabels: (t: (key: string) => string) => ({ usdLabel: `${t('shift_additional_cash')}, ${t('shift_additional_usd')}`, khrLabel: `${t('shift_additional_cash')}, ${t('shift_additional_khr')}` }), shiftCountBlockerKey: (key: string) => key }
    if (name.includes('shiftReportModel')) return {
      shiftMoneyText: (pair: { usd: unknown; khr: unknown }) => `${pair.usd}|${pair.khr}`,
      shiftHasUsd: () => true,
      shiftTypedHasUsd: () => false,
      shiftFiguresForViewer: (shift: unknown) => shift,
      // The real rule never answers null (owner, 13 Oct 2026, item 14: the additional row is always there, $0 included).
      shiftAdditionalCash: () => ({ usd: 0, khr: 0 }),
      shiftExpectedWithTypedAdditional: () => ({ usd: null, khr: null }),
    }
    if (name.includes('shiftCountRules')) return shiftCountRules
    if (name.includes('shiftLateClose')) return shiftLateClose
    if (name.includes('shiftTransport')) return {
      ...transportModule,
      // The seed rule is the transport's; a negative control replaces it here
      // rather than by rewriting the gate, which no longer holds a copy.
      ...(seedRule ? { carryOverCloseSeedMs: seedRule } : {}),
      fetchCurrentShift: async () => shiftState,
      pendingShiftMutation: () => saved,
      closeShiftById: (id: number, input: any) => { closeCall = { id, input }; return new Promise((resolve) => { resolveClose = resolve }) },
    }
    return { default: () => null }
  }, module, module.exports)

  const render = () => {
    cursor = 0
    const tree = module.exports.EndShiftButton({ branchId: 1 })
    effectQueue.splice(0).forEach((effect) => effect())
    return tree
  }
  const nodes = (tree: any): RenderNode[] => {
    if (Array.isArray(tree)) return tree.flatMap(nodes)
    if (!tree || typeof tree !== 'object') return []
    // The shared carry-over components are pure functions of their props --
    // they hold no hooks of their own -- so the harness renders them in place
    // to reach the fields the fold moved inside them.
    const own = typeof tree.type === 'function' && /^(CarryOver|LateClose|LateCount)/.test(tree.type.name)
      ? nodes(tree.type(tree.props)) : []
    return [tree, ...own, ...nodes(tree.props?.children)]
  }
  module.exports.publishShift(module.exports.shiftCacheKey(4, 1, 'per_account'), shiftState)
  let tree = render()
  const carryButton = nodes(tree).find((node) => node.type === 'button' && String(node.props.className).includes('border-amber-500'))
  assert.ok(carryButton, 'the header offers the amber carry-over control')
  carryButton!.props.onClick()
  render()
  tree = render()
  const found = nodes(tree)
  return {
    time: found.find((node) => node.type === TimeMarker)?.props.value as string,
    reasonBox: found.filter((node) => node.type === "input" && node.props["aria-label"] === "shift_late_reason"),
    notCounted: found.some((node) => node.type === "p" && node.props.children === "shift_late_not_counted"),
    typeReason: (value: string) => nodes(render()).find((node) => node.type === "input" && node.props["aria-label"] === "shift_late_reason")!.props.onChange({ target: { value } }),
    label: found.find((node) => node.type === SubmitMarker)?.props.label as string,
    pairs: found.filter((node) => node.type === PairMarker).map((node) => node.props),
    // The fact strip CarryOverIntro renders, flattened to label -> value. The
    // component filters nothing out itself; falsy entries are its own "omit".
    header: found.find((node) => typeof node.type === 'function' && node.type.name === 'ShiftHeaderRow')?.props.shift as { user_name?: string } | undefined,
    facts: Object.fromEntries(found
      .filter((node) => typeof node.type === 'function' && node.type.name === 'ShiftFactStrip')
      .flatMap((node) => (node.props.facts as any[]) || [])
      .filter(Boolean)
      .map((fact: any) => [fact.label, fact.value])) as Record<string, string>,
    submit: () => nodes(render()).find((node) => node.type === SubmitMarker)!.props.onClick(),
    finish: (value: any) => resolveClose(value),
    call: () => closeCall,
    notices,
  }
}

try {
  const fresh = openCarryOverPanel(gate, null)
  assert.equal(fresh.time, '23:59',
    "a stale row whose next segment is today: the picker starts at 23:59 of the row's own day")
  assert.equal(fresh.reasonBox.length, 1, 'the late form shows the reason box')
  assert.equal(fresh.label, 'shift_action_close', 'with nothing unacknowledged, the button writes rather than retries')
  checks += 3
  console.log('  ok - executed: a stale row starts the picker at 23:59 of its own day')

  // A later segment on the SAME day: the picker starts a minute before that opening.
  const SAME_DAY_NEXT = '2026-08-30T08:30:00.000Z'
  const sameDay = openCarryOverPanel(gate, null, { ...currentShift, previous_open_close_before: SAME_DAY_NEXT })
  assert.equal(sameDay.time, '15:29', 'a later segment opened 15:30 the same day: the picker starts at 15:29')
  assert.equal(shiftLateClose.lateCloseDefaultTime('2026-08-30', SAME_DAY_NEXT, EARLIER_OPENED_AT), '15:29')
  checks += 2
  console.log('  ok - executed: a later segment on the same day starts the picker a minute before it')

  // Never before the row's own opening, on the whole minute the field holds.
  assert.equal(shiftLateClose.lateCloseDefaultTime('2026-08-30', '2026-08-30T01:00:20.000Z', '2026-08-30T01:00:10.000Z'), '08:01',
    "clamped up to the first whole minute at or after the row's own opening")
  assert.equal(shiftLateClose.lateCloseDefaultTime('2026-08-30', null, EARLIER_OPENED_AT), '23:59', 'no later segment: 23:59')
  assert.equal(shiftLateClose.lateCloseDefaultTime('2026-08-30', '2026-08-31T01:30:00.000Z', EARLIER_OPENED_AT), '23:59',
    'a later segment on a LATER day never moves it')
  checks += 3
  console.log('  ok - executed: the default never precedes the row\'s own opening')

  // The strip the cashier reads the picker against.
  assert.equal(fresh.header?.user_name, 'sopheak', 'the header row above the strip names the account that opened the row')
  assert.equal(fresh.facts.shift_previous_open_close_before, NEXT_STALE_OPENED_AT,
    'and the bound the close must precede, formatted by the shop\'s own date-time formatter')
  assert.equal(fresh.facts.shift_opened_at, EARLIER_OPENED_AT, 'beside the row\'s own opening, unchanged')
  checks += 3
  console.log('  ok - executed: the strip shows the username and the bound')

  // The count is hidden while a later segment follows; with none, it is asked.
  assert.equal(fresh.pairs.some((pair) => pair.label === 'shift_late_count_now'), false, 'a later segment follows: no count fields render')
  assert.equal(fresh.notCounted, true, 'and the line says it is not counted')
  const unbounded = openCarryOverPanel(gate, null, { ...currentShift, previous_open_close_before: null })
  assert.equal(unbounded.pairs.some((pair) => pair.label === 'shift_late_count_now'), true, 'with no later segment the count is asked as Cash in drawer now')
  assert.equal(unbounded.facts.shift_previous_open_close_before, undefined, 'and the strip shows no bound cell')
  checks += 4
  console.log('  ok - executed: the count follows whether a later segment is open')

  // The write: blocked with no reason; with one, the reason, the default time and the row's revision.
  fresh.submit()
  assert.equal(fresh.call(), null, 'no reason: nothing is written')
  fresh.typeReason('  forgot to close  ')
  fresh.submit()
  assert.equal(fresh.call().id, 60, 'the close is addressed to the EARLIER shift, not today\'s')
  assert.equal(fresh.call().input.expectedRevision, 1, 'and carries that row\'s revision')
  assert.equal(fresh.call().input.reason, 'forgot to close', 'with the trimmed reason')
  assert.equal(fresh.call().input.closedAt, undefined, 'the default 23:59 sends no time; the Worker stamps 23:59:59')
  fresh.finish({ shift: { id: 60, closing_counted_usd: null, closing_counted_khr: null, closed_at: '2026-08-30T16:59:59.000Z' } })
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
  assert.equal(fresh.notices.length > 0, true, 'and the confirmation is shown')
  checks += 6
  console.log('  ok - executed: the write names the earlier row, its revision and the reason')

  // The replay: an unacknowledged close owns the form until it resolves.
  const replay = openCarryOverPanel(gate, { action: 'close', body: {
    closed_at: '2026-08-30T05:00:00.000Z', reason: 'forgot', closing_counted_usd: 12, closing_counted_khr: 8_000,
    additional_cash_usd: null, additional_cash_khr: null, closing_note: 'left open overnight',
  } }, { ...currentShift, previous_open_close_before: null })
  assert.equal(replay.time, '12:00', 'an unacknowledged close shows ITS closing time, never a fresh default')
  assert.equal(replay.label, 'retry', 'and offers Retry rather than a second write')
  assert.ok(replay.pairs.every((pair) => pair.disabled === true), 'its fields are frozen on the body that will be replayed')
  assert.equal(replay.pairs.find((pair) => pair.label === 'shift_late_count_now')?.usd, '12', 'showing the frozen counted drawer')
  checks += 4
  console.log('  ok - executed: an unacknowledged carry-over close is replayed, not re-typed')
} finally {
  globalThis.window = oldWindow
}

console.log(`\nshiftCarryOverClose: all ${checks} checks passed`)
