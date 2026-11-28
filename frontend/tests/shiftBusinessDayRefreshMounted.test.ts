import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { advanceSourceTimers, createHarness, installSteppedClock } from './mountedComponentHarness.ts'
import { businessDayKey, createBusinessDayWatch, listenForBusinessDay, msUntilNextBusinessDay, readShowsDay } from '../src/components/pos/businessDayWatch.ts'

// posrel defect 1 (owner rule: the first use of POS each day prompts for opening cash): a POS left open overnight never re-read /api/shifts/current, so
// the prompt did not come back next morning. ShiftGate now re-reads ONCE per Cambodia day change (timer to the next midnight, window focus, tab visible,
// POS shown again) and never polls.
// Mutants killed (each turns one assertion red):
//   the gate no longer starts the day watch                          -> "mutant: the gate without the day watch is caught"
//   the watch re-reads on every event, not once per day change       -> "the watch reads once per day change, whatever arrives after it"
//   the timer re-arms every 30 s (a poll)                            -> "a day change while POS stays open re-reads once and the prompt comes back"
//   the day key uses UTC, not Cambodia                               -> "the business day is the Cambodia day"
//   the timer is not cleared when POS is hidden                      -> "listeners: ... cleanup removes everything"
// posfix (S1, the review): the new day counts as handled only after a read that succeeded and shows the new day.
//   the day is consumed before the read succeeds                     -> "a failed read leaves the day unhandled ...", "a read that still returns yesterday ..."
//   no in-flight guard (a second read starts while one runs)         -> "events during one read start no second read"
//   no retry cap (an endless poll after failures)                    -> "retries are at most three, five minutes apart, per day"
//   the midnight timer fires 1 s past midnight, not 60 s             -> "the business day is the Cambodia day"

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const gateSource = readFileSync(new URL('../src/components/pos/ShiftGate.tsx', import.meta.url), 'utf8')
const posSource = readFileSync(new URL('../src/components/pos/POS.tsx', import.meta.url), 'utf8')
const HOUR = 3_600_000
let failed = 0
async function runTest(name: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

await runTest('the business day is the Cambodia day', () => {
  assert.equal(businessDayKey(Date.UTC(2026, 10, 28, 16, 59, 59)), '2026-11-28', '23:59:59 in Phnom Penh')
  assert.equal(businessDayKey(Date.UTC(2026, 10, 28, 17, 0, 0)), '2026-11-29', 'midnight in Phnom Penh')
  assert.equal(businessDayKey(Date.UTC(2026, 10, 28, 0, 0, 0)), '2026-11-28', 'early morning UTC is still the same Cambodia day')
  assert.equal(msUntilNextBusinessDay(Date.UTC(2026, 10, 28, 16, 59, 0)), 120_000, 'one minute to midnight plus sixty seconds')
  assert.equal(msUntilNextBusinessDay(Date.UTC(2026, 10, 28, 17, 0, 0)), 24 * HOUR + 60_000, 'at midnight the next one is a day away')
})

await runTest('a read counts for the new day only when it succeeded and shows the new day', () => {
  const day = '2026-11-29'
  assert.equal(readShowsDay({ ok: false, businessDate: null }, day), false, 'a failed read')
  assert.equal(readShowsDay({ ok: true, businessDate: null }, day), true, 'no row for today: the prompt shows')
  assert.equal(readShowsDay({ ok: true, businessDate: '2026-11-28' }, day), false, "yesterday's row: the Worker's clock is behind")
  assert.equal(readShowsDay({ ok: true, businessDate: '2026-11-29' }, day), true)
  assert.equal(readShowsDay({ ok: true, businessDate: '2026-11-30' }, day), true, 'a row not earlier than the day counts')
})

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
const MIDNIGHT_MS = Date.UTC(2026, 10, 28, 17, 0, 0)

/** The real watch and listeners with a fake clock, fake timers and reads the test settles by hand (true = read ok and shows the day, false = it did not, Error = it failed). */
function rig(startMs: number) {
  const state = { ms: startMs }
  const reads: Array<(outcome: boolean | Error) => void> = []
  const handlers = new Map<string, Set<() => void>>()
  const bucket = (type: string) => handlers.get(type) ?? handlers.set(type, new Set()).get(type)!
  const target = { addEventListener: (type: string, fn: () => void) => { bucket(type).add(fn) }, removeEventListener: (type: string, fn: () => void) => { bucket(type).delete(fn) } }
  const doc = { ...target, visibilityState: 'visible' }
  const timers = new Map<number, { cb: () => void; ms: number }>(); let nextTimer = 1
  const watch = createBusinessDayWatch(() => state.ms, () => new Promise<boolean>((resolve, reject) => { reads.push((outcome) => outcome instanceof Error ? reject(outcome) : resolve(outcome)) }))
  const stop = listenForBusinessDay(watch, { now: () => state.ms, win: target, doc, setTimer: (cb, delay) => { timers.set(nextTimer, { cb, ms: delay }); return nextTimer++ }, clearTimer: (h) => { timers.delete(h as number) } })
  const fire = (type: string) => { for (const fn of [...bucket(type)]) fn() }
  const settle = async (index: number, outcome: boolean | Error) => { reads[index](outcome); await flush() }
  const retryTimers = () => [...timers.values()].filter((timer) => timer.ms === 300_000)
  return { state, reads, bucket, doc, timers, stop, fire, settle, retryTimers }
}

await runTest('the watch reads once per day change, whatever arrives after it', async () => {
  const run = rig(Date.UTC(2026, 10, 28, 3, 0, 0))
  run.fire('focus'); assert.equal(run.reads.length, 0, 'same day: nothing')
  run.state.ms = MIDNIGHT_MS + 1_000
  run.fire('focus')
  await run.settle(0, true)
  run.fire('focus'); run.fire('visibilitychange')
  assert.equal(run.reads.length, 1, 'events after a read that worked cost no more reads')
  run.state.ms += 24 * HOUR
  run.fire('focus')
  assert.equal(run.reads.length, 2, 'the next day is the next read')
})

await runTest('a failed read leaves the day unhandled: the next event reads again, and a good read ends it', async () => {
  const run = rig(Date.UTC(2026, 10, 28, 3, 0, 0))
  run.state.ms = MIDNIGHT_MS + 60_000
  run.fire('focus')
  await run.settle(0, new Error('router off overnight'))
  run.fire('focus')
  assert.equal(run.reads.length, 2, 'the failed read did not use up the day')
  await run.settle(1, true)
  run.fire('focus'); run.fire('visibilitychange')
  assert.equal(run.reads.length, 2, 'a read that worked ends the day')
})

await runTest('a read that still returns yesterday leaves the day unhandled', async () => {
  const run = rig(Date.UTC(2026, 10, 28, 3, 0, 0))
  run.state.ms = MIDNIGHT_MS + 5_000
  run.fire('focus')
  await run.settle(0, false)
  run.fire('visibilitychange')
  assert.equal(run.reads.length, 2, "the device clock ran ahead of the Worker's: the stale row used up nothing")
  await run.settle(1, true)
  run.fire('focus')
  assert.equal(run.reads.length, 2)
})

await runTest('events during one read start no second read', async () => {
  const run = rig(Date.UTC(2026, 10, 28, 3, 0, 0))
  run.state.ms = MIDNIGHT_MS + 60_000
  run.fire('focus'); run.fire('visibilitychange'); run.fire('focus')
  const midnightTimer = [...run.timers.values()].find((timer) => timer.ms > HOUR)!
  midnightTimer.cb()
  assert.equal(run.reads.length, 1, 'focus, a visible tab and the midnight timer while a read runs: one read')
  await run.settle(0, false)
  assert.equal(run.reads.length, 1, 'the retry waits five minutes')
})

await runTest('retries are at most three, five minutes apart, per day', async () => {
  const run = rig(Date.UTC(2026, 10, 28, 3, 0, 0))
  run.state.ms = MIDNIGHT_MS + 60_000
  run.fire('focus')
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await run.settle(attempt, new Error('offline'))
    assert.equal(run.retryTimers().length, 1, `retry ${attempt + 1} is one five-minute timer`)
    run.retryTimers()[0].cb()
    assert.equal(run.reads.length, attempt + 2)
    run.timers.forEach((timer, handle) => { if (timer.ms === 300_000) run.timers.delete(handle) })
  }
  await run.settle(3, new Error('offline'))
  assert.equal(run.retryTimers().length, 0, 'no fourth retry timer: never an endless poll')
  run.fire('focus')
  assert.equal(run.reads.length, 5, 'a real event still reads')
  await run.settle(4, new Error('offline'))
  assert.equal(run.retryTimers().length, 0, 'and still schedules no retry')
  run.state.ms += 24 * HOUR
  run.fire('focus')
  await run.settle(5, new Error('offline'))
  assert.equal(run.retryTimers().length, 1, 'the next day has its own three')
})

await runTest('listeners: focus and a visible tab check the day, a hidden tab does not, cleanup removes everything', async () => {
  const run = rig(Date.UTC(2026, 10, 28, 3, 0, 0))
  assert.equal(run.timers.size, 1, 'one timer, to the next midnight')
  assert.equal([...run.timers.values()][0].ms, msUntilNextBusinessDay(run.state.ms))
  run.state.ms = Date.UTC(2026, 10, 28, 17, 5, 0)
  run.doc.visibilityState = 'hidden'
  run.fire('visibilitychange')
  assert.equal(run.reads.length, 0, 'a tab that stays hidden reads nothing')
  run.doc.visibilityState = 'visible'
  run.fire('visibilitychange'); run.fire('focus')
  assert.equal(run.reads.length, 1, 'a visible tab reads once and the focus after it costs nothing')
  await run.settle(0, false)
  assert.equal(run.retryTimers().length, 1)
  run.stop()
  assert.equal(run.bucket('focus').size + run.bucket('visibilitychange').size + run.timers.size, 0, 'a hidden POS keeps no listener or timer, retry included')
})

const EMPLOYEE = { id: 7, username: 'sokha', name: 'Sokha', role_code: 'cashier', permissions: { pos: true, sales: true } }
const policy = { scope_mode: 'per_account', admin_exempt: true }
const registered = { shift: null, policy, exempt: false, needs_registration: false, is_open: true, can_end: true, previous_open_shift: null, previous_open_close_before: null }
const unregistered = { ...registered, needs_registration: true, is_open: false, can_end: false }

type World = { state: unknown; fetches: number; failing?: boolean }
async function mountGate(world: World, props: Record<string, unknown>, mutateSource?: (key: string, code: string) => string) {
  const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(EMPLOYEE), businessos_read_session: 'read-session-of-sokha' }, ...(mutateSource ? { mutateSource } : {}) })
  const page = await harness.mount({
    component: 'components/pos/ShiftGate.tsx',
    props: { branchId: 1, branchName: 'Shop', onSwitchBranch: () => {}, ...props },
    app: {
      page: 'pos', language: 'en', t: (key: string) => en[key] ?? key, user: EMPLOYEE, settings: {}, notify: () => {},
      fmtUSD: (value: unknown) => `${Number(value || 0).toFixed(2)}`, fmtKHR: (value: unknown) => `${Number(value || 0)}៛`,
      hasPermission: () => true, can: () => true, canAccessPage: () => true, getPermissions: () => ({}),
    },
    doubles: { 'api/shiftTransport.ts': { fetchCurrentShift: async () => { world.fetches += 1; if (world.failing) throw new Error('offline'); return world.state }, pendingShiftMutation: () => null } },
  })
  await page.settle()
  return { page, harness }
}
const advance = async (page: { settle(): Promise<void> }, clock: { advance(ms: number): void }, ms: number) => {
  await act(async () => { await advanceSourceTimers(ms, clock) })
  await page.settle()
}

async function overnight(mutateSource?: (key: string, code: string) => string) {
  const world: World = { state: registered as unknown, fetches: 0 }
  const { page, harness } = await mountGate(world, { active: true }, mutateSource)
  const clock = installSteppedClock()
  return { world, page, harness, clock, done: async () => { clock.restore(); await page.unmount(); await harness.close() } }
}

await runTest('a day change while POS stays open re-reads once and the prompt comes back', async () => {
  const run = await overnight()
  try {
    assert.equal(run.world.fetches, 1, 'one read at mount')
    assert.equal(run.page.text().includes(en.shift_register_title), false, 'yesterday the till was registered')
    run.world.state = unregistered
    await advance(run.page, run.clock, msUntilNextBusinessDay(Date.now()) + 5_000)
    assert.equal(run.world.fetches, 2, 'a day change while POS stays open re-reads once')
    assert.equal(run.page.text().includes(en.shift_register_title), true, 'the opening-cash prompt is shown')
    await advance(run.page, run.clock, 20 * HOUR)
    assert.equal(run.world.fetches, 2, 'events after the change cost no more reads')
  } finally { await run.done() }
})

await runTest('no timer polls: a quiet day is one read at mount', async () => {
  const run = await overnight()
  try {
    const left = msUntilNextBusinessDay(Date.now())
    await advance(run.page, run.clock, Math.max(0, left - 10_000))
    assert.equal(run.world.fetches, 1, 'six hours or twenty, before midnight nothing is read')
  } finally { await run.done() }
})

await runTest('showing POS again after the day changed re-reads once; a hidden POS keeps no timer', async () => {
  const run = await overnight()
  try {
    await run.page.render({ branchId: 1, branchName: 'Shop', active: false })
    await run.page.settle()
    run.world.state = unregistered
    await advance(run.page, run.clock, msUntilNextBusinessDay(Date.now()) + 5_000)
    assert.equal(run.world.fetches, 1, 'a hidden POS keeps no listener or timer, so nothing is read while it is hidden')
    await run.page.render({ branchId: 1, branchName: 'Shop', active: true })
    await run.page.settle()
    assert.equal(run.world.fetches, 2, 'showing POS again after the day changed re-reads once')
    assert.equal(run.page.text().includes(en.shift_register_title), true)
    await run.page.render({ branchId: 1, branchName: 'Shop', active: false })
    await run.page.render({ branchId: 1, branchName: 'Shop', active: true })
    await run.page.settle()
    assert.equal(run.world.fetches, 2, 'showing POS again the same day reads nothing')
  } finally { await run.done() }
})

await runTest('a failed read at midnight does not lose the prompt: showing POS the next morning reads again and asks', async () => {
  const run = await overnight()
  try {
    run.world.failing = true
    await advance(run.page, run.clock, msUntilNextBusinessDay(Date.now()) + 5_000)
    assert.equal(run.world.fetches, 2, 'the midnight read ran and failed')
    assert.equal(run.page.text().includes(en.shift_register_title), false, 'nothing to show yet')
    run.world.failing = false; run.world.state = unregistered
    await run.page.render({ branchId: 1, branchName: 'Shop', active: false })
    await run.page.render({ branchId: 1, branchName: 'Shop', active: true })
    await run.page.settle()
    assert.equal(run.world.fetches, 3, 'the morning re-show read again')
    assert.equal(run.page.text().includes(en.shift_register_title), true, 'the opening-cash prompt is shown')
  } finally { await run.done() }
})

await runTest("a read that still returns yesterday's row does not lose the prompt either", async () => {
  const run = await overnight()
  try {
    run.world.state = { ...registered, shift: { id: 1, business_date: businessDayKey(Date.now()), opened_at: new Date().toISOString(), capabilities: {} } }
    await advance(run.page, run.clock, msUntilNextBusinessDay(Date.now()) + 5_000)
    assert.equal(run.world.fetches, 2, "the midnight read answered with the old day's row")
    run.world.state = unregistered
    await run.page.render({ branchId: 1, branchName: 'Shop', active: false })
    await run.page.render({ branchId: 1, branchName: 'Shop', active: true })
    await run.page.settle()
    assert.equal(run.world.fetches, 3, "yesterday's row did not use up the day")
    assert.equal(run.page.text().includes(en.shift_register_title), true)
  } finally { await run.done() }
})

await runTest('mutant: the gate without the day watch is caught', async () => {
  const run = await overnight((key, code) => key.endsWith('ShiftGate.tsx') ? code.replace('if (!active || !dayWatchRef.current) return', 'return') : code)
  try {
    run.world.state = unregistered
    await advance(run.page, run.clock, msUntilNextBusinessDay(Date.now()) + 5_000)
    assert.equal(run.world.fetches, 1, 'the unmutated gate would have read twice')
  } finally { await run.done() }
})

await runTest('source: the watch is mounted by the gate that POS renders, behind the active flag', () => {
  assert.match(gateSource, /listenForBusinessDay\(dayWatchRef\.current,/)
  assert.match(gateSource, /if \(!active \|\| !dayWatchRef\.current\) return/)
  assert.match(gateSource, /createBusinessDayWatch\(\(\) => Date\.now\(\), \(day\) => refreshRef\.current\(\)\.then\(\(read\) => readShowsDay\(read, day\)\)\)/)
  assert.match(posSource, /<ShiftGate[^>]*\bactive=\{isActive\}/)
})

if (failed > 0) { console.error(`${failed} failed`); process.exit(1) }
console.log('shiftBusinessDayRefreshMounted: all passed')
