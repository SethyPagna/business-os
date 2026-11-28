import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { advanceSourceTimers, createHarness, installSteppedClock } from './mountedComponentHarness.ts'
import { businessDayKey, createBusinessDayWatch, listenForBusinessDay, msUntilNextBusinessDay } from '../src/components/pos/businessDayWatch.ts'

// posrel defect 1 (owner rule: the first use of POS each day prompts for opening cash): a POS left open overnight never re-read /api/shifts/current, so
// the prompt did not come back next morning. ShiftGate now re-reads ONCE per Cambodia day change (timer to the next midnight, window focus, tab visible,
// POS shown again) and never polls.
// Mutants killed (each turns one assertion red):
//   the gate no longer starts the day watch                          -> "mutant: the gate without the day watch is caught"
//   the watch re-reads on every event, not once per day change       -> "the watch reads once per day change, whatever arrives after it"
//   the timer re-arms every 30 s (a poll)                            -> "a day change while POS stays open re-reads once and the prompt comes back"
//   the day key uses UTC, not Cambodia                               -> "the business day is the Cambodia day"
//   the timer is not cleared when POS is hidden                      -> "listeners: ... cleanup removes everything"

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
  assert.equal(msUntilNextBusinessDay(Date.UTC(2026, 10, 28, 16, 59, 0)), 61_000, 'one minute to midnight plus one second')
  assert.equal(msUntilNextBusinessDay(Date.UTC(2026, 10, 28, 17, 0, 0)), 24 * HOUR + 1_000, 'at midnight the next one is a day away')
})

await runTest('the watch reads once per day change, whatever arrives after it', () => {
  let ms = Date.UTC(2026, 10, 28, 3, 0, 0), reads = 0
  const watch = createBusinessDayWatch(() => ms, () => { reads += 1 })
  assert.equal(watch.check(), false); assert.equal(reads, 0, 'same day: nothing')
  ms = Date.UTC(2026, 10, 28, 17, 0, 1)
  assert.equal(watch.check(), true); assert.equal(watch.check(), false); assert.equal(watch.check(), false)
  assert.equal(reads, 1, 'events after the change cost no more reads')
  ms += 24 * HOUR
  watch.check()
  assert.equal(reads, 2, 'the next day is the next read')
})

await runTest('listeners: focus and a visible tab check the day, a hidden tab does not, cleanup removes everything', () => {
  let ms = Date.UTC(2026, 10, 28, 3, 0, 0), reads = 0
  const handlers = new Map<string, Set<() => void>>()
  const bucket = (type: string) => handlers.get(type) ?? handlers.set(type, new Set()).get(type)!
  const target = { addEventListener: (type: string, fn: () => void) => { bucket(type).add(fn) }, removeEventListener: (type: string, fn: () => void) => { bucket(type).delete(fn) } }
  const doc = { ...target, visibilityState: 'hidden' }
  const timers = new Map<number, { cb: () => void; ms: number }>(); let nextTimer = 1
  const watch = createBusinessDayWatch(() => ms, () => { reads += 1 })
  const stop = listenForBusinessDay(watch, { now: () => ms, win: target, doc, setTimer: (cb, delay) => { timers.set(nextTimer, { cb, ms: delay }); return nextTimer++ }, clearTimer: (h) => { timers.delete(h as number) } })
  assert.equal(timers.size, 1, 'one timer, to the next midnight')
  assert.equal([...timers.values()][0].ms, msUntilNextBusinessDay(ms))
  ms = Date.UTC(2026, 10, 28, 17, 5, 0)
  for (const fn of bucket('visibilitychange')) fn()
  assert.equal(reads, 0, 'a tab that stays hidden reads nothing')
  doc.visibilityState = 'visible'
  for (const fn of bucket('visibilitychange')) fn()
  for (const fn of bucket('focus')) fn()
  assert.equal(reads, 1, 'a visible tab reads once and the focus after it costs nothing')
  stop()
  assert.equal(bucket('focus').size + bucket('visibilitychange').size + timers.size, 0, 'a hidden POS keeps no listener or timer')
})

const EMPLOYEE = { id: 7, username: 'sokha', name: 'Sokha', role_code: 'cashier', permissions: { pos: true, sales: true } }
const policy = { scope_mode: 'per_account', admin_exempt: true }
const registered = { shift: null, policy, exempt: false, needs_registration: false, is_open: true, can_end: true, previous_open_shift: null, previous_open_close_before: null }
const unregistered = { ...registered, needs_registration: true, is_open: false, can_end: false }

async function mountGate(world: { state: unknown; fetches: number }, props: Record<string, unknown>, mutateSource?: (key: string, code: string) => string) {
  const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(EMPLOYEE), businessos_read_session: 'read-session-of-sokha' }, ...(mutateSource ? { mutateSource } : {}) })
  const page = await harness.mount({
    component: 'components/pos/ShiftGate.tsx',
    props: { branchId: 1, branchName: 'Shop', onSwitchBranch: () => {}, ...props },
    app: {
      page: 'pos', language: 'en', t: (key: string) => en[key] ?? key, user: EMPLOYEE, settings: {}, notify: () => {},
      fmtUSD: (value: unknown) => `${Number(value || 0).toFixed(2)}`, fmtKHR: (value: unknown) => `${Number(value || 0)}៛`,
      hasPermission: () => true, can: () => true, canAccessPage: () => true, getPermissions: () => ({}),
    },
    doubles: { 'api/shiftTransport.ts': { fetchCurrentShift: async () => { world.fetches += 1; return world.state }, pendingShiftMutation: () => null } },
  })
  await page.settle()
  return { page, harness }
}
const advance = async (page: { settle(): Promise<void> }, clock: { advance(ms: number): void }, ms: number) => {
  await act(async () => { await advanceSourceTimers(ms, clock) })
  await page.settle()
}

async function overnight(mutateSource?: (key: string, code: string) => string) {
  const world = { state: registered as unknown, fetches: 0 }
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
  assert.match(gateSource, /createBusinessDayWatch\(\(\) => Date\.now\(\), \(\) => \{ void refreshRef\.current\(\) \}\)/)
  assert.match(posSource, /<ShiftGate[^>]*\bactive=\{isActive\}/)
})

if (failed > 0) { console.error(`${failed} failed`); process.exit(1) }
console.log('shiftBusinessDayRefreshMounted: all passed')
