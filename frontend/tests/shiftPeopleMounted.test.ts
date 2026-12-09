// A122: the Shift history popup for a viewer who may see every shift (scope "all"), mounted for real with only the Worker transport doubled.
// The people level is the first screen, so these are the paths every real user takes:
//   - people -> a person -> page 2 -> Back -> another person: that person's list is read from PAGE 1 (the person is part of the page scope);
//   - people -> a person -> a shift -> cancel it -> Back, Back: the people level shows the NEW status, and the people were read exactly once
//     on the way back (a shift action while the people level is hidden reads nothing; coming back is the one read);
//   - on the person's page the search box says "Search shift ID".
// Three mutants of the real source prove the assertions discriminate (the page scope without the person, the one read on coming back,
// the hidden-level guard).
//
// Run: node tests/shiftPeopleMounted.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { accessibleText, createHarness, type MemoryNode } from './mountedComponentHarness.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>

let failed = 0
async function runTest(name: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

const ADMIN = { id: 1, username: 'owner', name: 'Owner', role_code: 'admin', permissions: { all: true } }
const MODAL = 'components/shifts/ShiftHistoryModal.tsx'

const shiftRow = (id: number, userId: number, userName: string, extra: Record<string, unknown> = {}) => ({
  id, shift_code: `S-TEST-${id}`, scope_mode: 'per_account', user_id: userId, user_name: userName, branch_id: 1, branch_name: 'Shop',
  business_date: '2026-12-08', opened_at: '2026-12-08T01:00:00.000Z', opening_float_usd: 20, opening_float_khr: 0, opening_note: null,
  closed_at: null, closing_counted_usd: null, closing_counted_khr: null, closing_note: null, closed_by_user_id: null, closed_by_user_name: null,
  revision: 1, capabilities: { can_edit: false, can_close: false, can_reopen: false, can_cancel: true }, cancelled_at: null, cancelled_by_user_id: null,
  cancelled_by_user_name: null, cancel_reason: null, parent_shift_id: null, close_before: null, reopen_reason: null, reopened_by_user_id: null,
  reopened_by_user_name: null, additional_cash_usd: 0, additional_cash_khr: 0, branch_active: true, reconciliation: null, figures: null, ...extra,
})

async function run(mutate?: (key: string, code: string) => string) {
  const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(ADMIN), businessos_read_session: 'read-session-of-owner' }, mutateSource: mutate })
  // The harness window's event methods do nothing, so no shift-state event would ever reach the popup. Back them with a real EventTarget
  // for this test (restored by `walk`), so a shift action's event is delivered exactly as in the browser.
  const browserWindow = globalThis.window as unknown as Record<string, unknown>
  const savedEvents = { add: browserWindow.addEventListener, remove: browserWindow.removeEventListener, dispatch: browserWindow.dispatchEvent }
  const target = new EventTarget()
  browserWindow.addEventListener = (type: string, listener: EventListener) => target.addEventListener(type, listener)
  browserWindow.removeEventListener = (type: string, listener: EventListener) => target.removeEventListener(type, listener)
  browserWindow.dispatchEvent = (event: Event) => target.dispatchEvent(event)
  const restoreEvents = () => { browserWindow.addEventListener = savedEvents.add; browserWindow.removeEventListener = savedEvents.remove; browserWindow.dispatchEvent = savedEvents.dispatch }
  const state = { aStatus: 'open' as 'open' | 'closed', cancelled: false, peopleCalls: 0, listCalls: [] as Array<Record<string, unknown>>, hold: false, held: [] as Array<() => void> }
  const rowA = () => shiftRow(21, 11, 'Cashier A', state.cancelled ? { cancelled_at: '2026-12-08T05:00:00.000Z' } : {})
  const people = () => ({ people: [
    { user_id: 11, user_name: 'Cashier A', status: state.aStatus, shift_count: 45, last: { id: 21, business_date: '2026-12-08', opened_at: '2026-12-08T01:00:00.000Z', closed_at: null, cancelled_at: null, branch_id: 1, branch_name: 'Shop', branch_active: true } },
    { user_id: 12, user_name: 'Cashier B', status: 'closed', shift_count: 45, last: { id: 31, business_date: '2026-12-07', opened_at: '2026-12-07T01:00:00.000Z', closed_at: '2026-12-07T10:00:00.000Z', cancelled_at: null, branch_id: 1, branch_name: 'Shop', branch_active: true } },
  ], scope: 'all', has_more: false })
  const page = await harness.mount({
    component: MODAL,
    props: { branchId: 1, notify: () => {} },
    app: {
      page: 'reports', language: 'en', t: (key: string) => en[key] ?? key, user: ADMIN, settings: {}, notify: () => {},
      fmtUSD: (value: unknown) => `${Number(value || 0).toFixed(2)}`, fmtKHR: (value: unknown) => `${Number(value || 0)}៛`,
      hasPermission: () => true, can: () => true, canAccessPage: () => true, getPermissions: () => ({}),
    },
    doubles: {
      'api/shiftTransport.ts': {
        listShiftPeople: async () => {
          state.peopleCalls += 1
          if (state.hold) await new Promise<void>((resolve) => { state.held.push(resolve) })
          return people()
        },
        listShifts: async (input: { userId?: number; page?: number; pageSize?: number }) => {
          state.listCalls.push({ userId: input.userId, page: input.page })
          const size = input.pageSize ?? 20, at = input.page ?? 1
          const rows = input.userId === 11 ? [rowA()] : []
          return { shifts: rows, scope: 'all', page: at, page_size: size, total: 45 }
        },
        fetchShiftHistory: async () => ({ shift: rowA(), amendments: [], segments: [rowA()] }),
        cancelShift: async () => { state.cancelled = true; state.aStatus = 'closed'; return { shift: rowA() } },
      },
    },
  })
  const buttons = (label: string): MemoryNode[] => page.findAll((node) => node.tagName === 'BUTTON' && accessibleText(node).includes(label))
  const person = (name: string): MemoryNode => page.findAll((node) => node.tagName === 'BUTTON' && accessibleText(node).startsWith(name))[0]
  return { harness, page, state, buttons, person, restoreEvents }
}

async function walk(mutate?: (key: string, code: string) => string) {
  const w = await run(mutate)
  const { page, state, buttons, person } = w
  const release = async () => { state.held.splice(0).forEach((resolve) => resolve()); await page.settle() }
  const fire = async () => {
    await act(async () => { (globalThis.window as unknown as { dispatchEvent(event: Event): boolean }).dispatchEvent(new Event('business-os:shift-state-changed')) })
    await page.settle()
  }
  try {
    await page.click(page.button(en.shift_history))
    assert.equal(state.peopleCalls, 1, 'the people level is read once on opening')
    assert.equal(state.listCalls.length, 0, 'no shift list is read while the people level is shown')
    assert.ok(person('Cashier A') && person('Cashier B'), 'a row per person')

    await page.click(person('Cashier A'))
    assert.deepEqual(state.listCalls.at(-1), { userId: 11, page: 1 }, 'a person\'s page reads that person from page 1')
    const search = page.find((node) => node.tagName === 'INPUT' && node.getAttribute('id') === 'shift-history-search', 'the search box')
    assert.equal(search.getAttribute('placeholder'), en.shift_person_search_placeholder, 'on a person\'s page the box says Search shift ID')
    await page.click(buttons(en.next)[0])
    assert.deepEqual(state.listCalls.at(-1), { userId: 11, page: 2 }, 'paged to 2')
    state.hold = true
    await page.click(buttons(en.back)[0])
    assert.ok(person('Cashier A') && person('Cashier B'), 'Back with nothing changed shows the rows at once, while the refresh is still in flight')
    assert.equal(page.text().includes(en.loading), false, 'and no loading line')
    assert.equal(state.peopleCalls, 2, 'Back to the people reads them once')
    state.hold = false
    await release()
    await page.click(person('Cashier B'))
    assert.deepEqual(state.listCalls.at(-1), { userId: 12, page: 1 }, 'another person starts at page 1, not at the page the last person was on')
    await page.click(buttons(en.back)[0])
    assert.equal(state.peopleCalls, 3)

    await fire()
    assert.equal(state.peopleCalls, 4, 'a shift-state event while the people level is on screen reads the people exactly once')
    await page.click(person('Cashier A'))
    await fire()
    assert.equal(state.peopleCalls, 4, 'a shift-state event while a person\'s page is on screen reads no people')
    await page.click(buttons('S-TEST-21')[0])
    await page.click(buttons(en.shift_action_cancel_shift)[0])
    await page.type(page.find((node) => node.tagName === 'TEXTAREA', 'the reason box'), 'Synthetic test')
    const before = state.peopleCalls
    const confirm = buttons(en.shift_action_cancel_shift)
    await page.click(confirm[confirm.length - 1])
    assert.equal(state.cancelled, true, 'the cancel went through')
    assert.equal(state.peopleCalls, before, 'a shift action while the people level is hidden reads no people')
    await page.click(buttons(en.back)[0])
    state.hold = true
    await page.click(buttons(en.back)[0])
    assert.equal(page.text().includes(en.loading), true, 'Back after an action shows the loading line while the read is in flight')
    assert.equal(person('Cashier A'), undefined, 'and not the old rows (no pre-action pill)')
    state.hold = false
    await release()
    assert.equal(state.peopleCalls, before + 1, 'coming back to the people is exactly one read')
    assert.ok(accessibleText(person('Cashier A')).includes(en.shift_status_closed), 'and then the row shows the new status')
    return null
  } finally { w.restoreEvents(); await page.unmount(); await w.harness.close() }
}

const mutant = (from: string, to: string) => (key: string, code: string): string => {
  if (key !== MODAL) return code
  if (!code.includes(from)) throw new Error(`mutant anchor not found: ${from}`)
  return code.replace(from, to)
}
const redOf = async (mutate: (key: string, code: string) => string): Promise<string> => {
  try { await walk(mutate) } catch (error) { return (error as Error).message }
  return ''
}

await runTest('people -> person -> page 2 -> Back -> another person starts at page 1; a shift action then Back reads the people once and shows the new status', async () => { await walk() })

await runTest('mutant: the person taken out of the page scope keeps page 2 for the next person', async () => {
  const message = await redOf(mutant('person?.user_id ?? null, app.user?.id,', 'app.user?.id,'))
  assert.match(message, /another person starts at page 1/, `red for the paging rule, got: ${message}`)
  console.log('  red:', message.replace(/\s+/g, ' ').slice(0, 90))
})
await runTest('mutant: the people read only on opening leaves the old status after the action', async () => {
  const message = await redOf(mutant('}, [peopleOnScreen, loadPeople])', '}, [open, loadPeople])'))
  assert.match(message, /reads them once|exactly one read|new status/, `red when coming back does not read the people, got: ${message}`)
  console.log('  red:', message.replace(/\s+/g, ' ').slice(0, 90))
})
await runTest('mutant: reading while the people level is hidden makes extra reads', async () => {
  const message = await redOf(mutant('if (!peopleOnScreen) return', 'if (!open) return'))
  assert.match(message, /reads them once|reads no people|exactly one read/, `red for the read count, got: ${message}`)
  console.log('  red:', message.replace(/\s+/g, ' ').slice(0, 90))
})

const mutantRed = async (name: string, from: string, to: string, expected: RegExp) => runTest(`mutant: ${name}`, async () => {
  const message = await redOf(mutant(from, to))
  assert.match(message, expected, `red for the rule, got: ${message}`)
  console.log('  red:', message.replace(/\s+/g, ' ').slice(0, 110))
})
await mutantRed('the listener subscribed before the on-screen check reads on a hidden level\'s event',
  '    if (!peopleOnScreen) return',
  '    if (!peopleOnScreen) { const early = () => { void loadPeople(true) }; window.addEventListener(SHIFT_STATE_CHANGED_EVENT, early); return () => window.removeEventListener(SHIFT_STATE_CHANGED_EVENT, early) }',
  /reads no people/)
await mutantRed('the event listener deleted from the people read leaves the visible level unrefreshed',
  'const refresh = () => { void loadPeople(true) }', 'const refresh = () => undefined', /reads the people exactly once/)
await mutantRed('the stale flag never set shows the old pill after an action',
  'const markStale = () => { if (!peopleOnScreenRef.current) setPeopleStale(true) }', 'const markStale = () => undefined', /loading line while the read is in flight/)
await mutantRed('loading shown whenever a read is in flight flickers the rows when nothing changed',
  ': !people || peopleStale ? <p role="status"', ': !people || peopleLoading ? <p role="status"', /shows the rows at once/)

if (failed) { console.error(`${failed} FAILED`); process.exit(1) }
