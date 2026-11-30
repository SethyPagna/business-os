import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { accessibleText, createHarness, propsOf, type MemoryNode } from './mountedComponentHarness.ts'

// Owner, 29 Nov 2026 (A96 + A97): "when shift is left open, and passed the day 23:59 ... can't open new shift" -- "option 1 close it first ...
// this is meant for the one who opens the shift. others not affected." The real ShiftGate, mounted with the Worker transport doubled:
//   - the account that opened an earlier day's still-open shift (`must_close` on GET /current) gets a blocking modal with only that shift's
//     late-close form: when today's shift is missing AND when someone else already opened today's shared shift; no "open today's shift
//     instead"; no way to dismiss it; a plain way out of POS (Leave POS, Sign out);
//   - after the close it re-reads and shows the next own stale row (oldest first), then the ordinary opening prompt;
//   - every other account goes straight to "Register opening cash" (no carry-over step), whether or not it may close the row;
//   - a stale tab that is refused by POST /open (409 close_previous_shift_first) is shown the close form for the row the 409 returns;
//   - a refusal of the close is shown in the modal, with "Ask an administrator to close it.".
// Mutants (each turns a check red): must_close ignored -> "blocked opener"; the carry-over step kept for everyone -> "non-opener";
// the modal made dismissible -> "no way to dismiss"; the 409 ignored -> "stale tab"; the refusal only toasted -> "refusal".

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const km = JSON.parse(readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>
const gateSource = readFileSync(new URL('../src/components/pos/ShiftGate.tsx', import.meta.url), 'utf8')

let failed = 0
async function runTest(name: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

const EMPLOYEE = { id: 7, username: 'sokha', name: 'Sokha', role_code: 'cashier', permissions: { pos: true, sales: true } }
const stale = (id: number, businessDate: string, options: { mustClose: boolean; canClose?: boolean }) => ({
  id, shift_code: `S-${businessDate.replace(/-/g, '')}-sokha`, scope_mode: 'per_account', user_id: 7, user_name: 'sokha', branch_id: 1, branch_name: 'Shop',
  business_date: businessDate, opened_at: `${businessDate}T01:00:00.000Z`, opening_float_usd: 20, opening_float_khr: 0, opening_note: null,
  closed_at: null, closing_counted_usd: null, closing_counted_khr: null, closing_note: null, closed_by_user_id: null, closed_by_user_name: null,
  revision: 0, capabilities: { can_edit: true, can_close: options.canClose ?? true, can_reopen: false, can_cancel: false }, cancelled_at: null, cancelled_by_user_id: null,
  cancelled_by_user_name: null, cancel_reason: null, parent_shift_id: null, close_before: null, reopen_reason: null, reopened_by_user_id: null,
  reopened_by_user_name: null, additional_cash_usd: 0, additional_cash_khr: 0, branch_active: true, late_close: true, must_close: options.mustClose,
})
const policy = { scope_mode: 'per_account', admin_exempt: true }
const missingToday = (row: unknown, closeBefore: string | null = null) => ({
  shift: null, policy, exempt: false, needs_registration: true, is_open: false, can_end: false, previous_open_shift: row, previous_open_close_before: closeBefore,
})
const todayOpenedByOther = (row: unknown) => ({
  shift: { ...stale(90, '2026-10-14', { mustClose: false }), user_id: 8, user_name: 'other', scope_mode: 'shop_wide' }, policy: { scope_mode: 'shop_wide', admin_exempt: true },
  exempt: false, needs_registration: false, is_open: true, can_end: true, previous_open_shift: row, previous_open_close_before: '2026-10-14T01:00:00.000Z',
})

const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(EMPLOYEE), businessos_read_session: 'read-session-of-sokha' } })

type CloseOutcome = { refuse?: Error & { code?: string; status?: number } }
async function mountGate(options: {
  states: unknown[]
  language?: 'en' | 'km'
  openThrows?: Error
  /** The pages the account may open (the real navigateTo refuses the others). Default: every page. */
  openablePages?: readonly string[]
  close?: CloseOutcome
  /** The harness to mount in: the default one, or one that loads ShiftGate.tsx with a rule broken (the mutants below). */
  surface?: Awaited<ReturnType<typeof createHarness>>
}) {
  const closes: Array<Record<string, unknown>> = []
  const opens: Array<Record<string, unknown>> = []
  const navigations: string[] = []
  const signOuts: number[] = []
  const notices: string[] = []
  let reads = 0
  const canAccessPage = (pageId: string) => options.openablePages == null || options.openablePages.includes(pageId)
  const language = options.language ?? 'en'
  const pack = language === 'km' ? km : en
  const page = await (options.surface ?? harness).mount({
    component: 'components/pos/ShiftGate.tsx',
    props: { branchId: 1, branchName: 'Shop' },
    app: {
      page: 'pos', language, t: (key: string) => pack[key] ?? key, user: EMPLOYEE, settings: {}, notify: (message: unknown) => { notices.push(String(message)) },
      fmtUSD: (value: unknown) => `${Number(value || 0).toFixed(2)}`, fmtKHR: (value: unknown) => `${Number(value || 0)}៛`,
      navigateTo: (pageId: string) => { if (canAccessPage(pageId)) navigations.push(pageId) }, logout: async () => { signOuts.push(1) },
      hasPermission: () => true, can: () => true, canAccessPage, getPermissions: () => ({}),
    },
    doubles: {
      'api/shiftTransport.ts': {
        // The Worker's answer follows what has been closed: states[n] is what /current says after n closes.
        fetchCurrentShift: async () => { reads += 1; return options.states[Math.min(closes.length, options.states.length - 1)] },
        pendingShiftMutation: () => null,
        openShift: async (input: Record<string, unknown>) => { opens.push(input); if (options.openThrows) throw options.openThrows; return missingToday(null) },
        closeShiftById: async (...args: unknown[]) => {
          closes.push(args[1] as Record<string, unknown>)
          if (options.close?.refuse) throw options.close.refuse
          return { shift: { ...stale(Number(args[0]), '2026-10-13', { mustClose: true }), closed_at: '2026-10-13T16:59:59.000Z' }, already_closed: false, is_open: false }
        },
      },
    },
  })
  const labelled = (label: string): MemoryNode[] => page.findAll((node) => node.tagName === 'INPUT' && (node.getAttribute('aria-label') ?? '').startsWith(label))
  const buttonByText = (text: string): MemoryNode | undefined => page.findAll((node) => node.tagName === 'BUTTON' && accessibleText(node).trim() === text)[0]
  const closeButton = (): MemoryNode | undefined => buttonByText(pack.shift_action_close)
  const title = (date: string) => pack.shift_must_close_title.replace('{date}', date)
  return { page, closes, opens, navigations, signOuts, notices, labelled, buttonByText, closeButton, pack, title, reads: () => reads }
}

await runTest('the opener, today missing: a blocking modal with only the late-close form; no "open today\'s shift instead", no registration form, no way to dismiss', async () => {
  const gate = await mountGate({ states: [missingToday(stale(51, '2026-10-13', { mustClose: true }))] })
  try {
    await gate.page.waitFor(() => gate.page.text().includes(gate.title('13/10/2026')), 'the must-close modal')
    assert.ok(gate.page.text().includes(en.shift_must_close_hint), 'You left it open. Close it to keep selling.')
    assert.equal(gate.labelled(en.shift_late_reason).length, 1, 'the late-close reason box')
    assert.ok(gate.closeButton(), 'a Close button')
    assert.equal(gate.page.text().includes(en.shift_register_hint), false, 'the opening prompt is not shown beside it')
    assert.equal(gate.page.findAll((node) => node.tagName === 'BUTTON' && /instead/i.test(accessibleText(node))).length, 0, 'no way to skip the close')
    assert.equal(gate.page.findAll((node) => node.tagName === 'BUTTON' && accessibleText(node).trim() === en.close).length, 0, 'no close-X: the modal cannot be dismissed')
    assert.equal(en.shift_must_close_title.includes('{date}'), true)
  } finally {
    await gate.page.unmount()
  }
})

await runTest('the opener, today\'s shared shift already opened by someone else: the same blocking modal', async () => {
  const gate = await mountGate({ states: [todayOpenedByOther(stale(51, '2026-10-13', { mustClose: true }))] })
  try {
    await gate.page.waitFor(() => gate.page.text().includes(gate.title('13/10/2026')), 'the must-close modal beside an open shared shift')
    assert.equal(gate.labelled(en.shift_late_reason).length, 1)
    assert.ok(gate.closeButton())
  } finally {
    await gate.page.unmount()
  }
})

await runTest('closing it sends the reason; the next own stale row (oldest first) is then asked, and after the last one the ordinary opening prompt shows', async () => {
  const first = stale(51, '2026-10-12', { mustClose: true })
  const second = stale(52, '2026-10-13', { mustClose: true })
  const gate = await mountGate({ states: [missingToday(first), missingToday(second), missingToday(null)] })
  try {
    await gate.page.waitFor(() => gate.page.text().includes(gate.title('12/10/2026')), 'the first stale day')
    assert.equal(propsOf(gate.closeButton() as MemoryNode).disabled, true, 'a reason is required')
    await gate.page.type(gate.labelled(en.shift_late_reason)[0], 'Forgot to close')
    await gate.page.click(gate.closeButton() as MemoryNode)
    assert.equal(gate.closes.length, 1)
    assert.equal(gate.closes[0].reason, 'Forgot to close')
    await gate.page.waitFor(() => gate.page.text().includes(gate.title('13/10/2026')), 'the second stale day is asked next')
    assert.equal(gate.page.text().includes(en.shift_register_hint), false, 'still not the opening prompt')
    await gate.page.type(gate.labelled(en.shift_late_reason)[0], 'Forgot again')
    await gate.page.click(gate.closeButton() as MemoryNode)
    assert.equal(gate.closes.length, 2)
    await gate.page.waitFor(() => gate.page.text().includes(en.shift_register_hint), 'the ordinary opening prompt')
    assert.equal(gate.page.text().includes(en.shift_must_close_hint), false, 'the must-close modal is gone')
  } finally {
    await gate.page.unmount()
  }
})

await runTest('another account goes straight to the opening prompt: no carry-over step, whether or not it may close the row', async () => {
  for (const canClose of [false, true]) {
    const gate = await mountGate({ states: [missingToday(stale(51, '2026-10-13', { mustClose: false, canClose }))] })
    try {
      await gate.page.waitFor(() => gate.page.text().includes(en.shift_register_hint), `the opening prompt (can_close ${canClose})`)
      assert.equal(gate.page.text().includes(en.shift_previous_open_title), false, 'no carry-over step')
      assert.equal(gate.page.text().includes(en.shift_must_close_hint), false, 'not blocked')
      assert.equal(gate.labelled(en.shift_late_reason).length, 0, 'no late-close form in the opening prompt')
      assert.ok(gate.buttonByText(en.shift_start), 'Start is offered')
    } finally {
      await gate.page.unmount()
    }
  }
})

await runTest('a stale tab refused by POST /open (409 close_previous_shift_first) is shown the close form for the row it returns', async () => {
  const row = stale(51, '2026-10-13', { mustClose: true })
  const refusal = Object.assign(new Error('Close your shift from 13/10/2026 first.'), { code: 'close_previous_shift_first', status: 409, previous_open_shift: row, previous_open_close_before: null })
  const gate = await mountGate({ states: [missingToday(null)], openThrows: refusal })
  try {
    await gate.page.waitFor(() => gate.page.text().includes(en.shift_register_hint), 'the opening prompt of a stale tab')
    await gate.page.click(gate.buttonByText(en.shift_start) as MemoryNode)
    await gate.page.waitFor(() => gate.page.text().includes(gate.title('13/10/2026')), 'the close form for the returned row')
    assert.equal(gate.labelled(en.shift_late_reason).length, 1)
    assert.equal(gate.notices.some((message) => message.includes('Close your shift from')), false, 'not shown as a toast the cashier can lose')
  } finally {
    await gate.page.unmount()
  }
})

await runTest('no trap: the modal keeps Leave POS (to the Dashboard) and Sign out', async () => {
  const gate = await mountGate({ states: [missingToday(stale(51, '2026-10-13', { mustClose: true }))] })
  try {
    await gate.page.waitFor(() => gate.page.text().includes(gate.title('13/10/2026')), 'the must-close modal')
    const leave = gate.buttonByText(en.shift_must_close_leave)
    assert.ok(leave, 'Leave POS')
    await gate.page.click(leave as MemoryNode)
    assert.deepEqual(gate.navigations, ['dashboard'])
    const signOut = gate.buttonByText(en.logout)
    assert.ok(signOut, 'Sign out')
    await gate.page.click(signOut as MemoryNode)
    assert.equal(gate.signOuts.length, 1)
  } finally {
    await gate.page.unmount()
  }
})

await runTest('Leave POS goes to the first page the account can open, never POS; with none to go to, it is not offered (Sign out stays)', async () => {
  const cases: Array<{ name: string; openablePages: string[]; expected: string | null }> = [
    { name: 'with Dashboard', openablePages: ['dashboard', 'sales', 'pos'], expected: 'dashboard' },
    { name: 'without Dashboard, with Sales', openablePages: ['sales', 'pos'], expected: 'sales' },
    { name: 'with only POS', openablePages: ['pos'], expected: null },
  ]
  for (const one of cases) {
    const gate = await mountGate({ states: [missingToday(stale(51, '2026-10-13', { mustClose: true }))], openablePages: one.openablePages })
    try {
      await gate.page.waitFor(() => gate.page.text().includes(gate.title('13/10/2026')), `the must-close modal ${one.name}`)
      const leave = gate.buttonByText(en.shift_must_close_leave)
      if (one.expected == null) assert.equal(leave, undefined, `${one.name}: no Leave POS`)
      else {
        assert.ok(leave, `${one.name}: Leave POS`)
        await gate.page.click(leave as MemoryNode)
        assert.deepEqual(gate.navigations, [one.expected], one.name)
      }
      assert.ok(gate.buttonByText(en.logout), `${one.name}: Sign out stays`)
    } finally {
      await gate.page.unmount()
    }
  }
})

await runTest('a refused close is shown in the modal with "Ask an administrator to close it."', async () => {
  const refuse = Object.assign(new Error('Closing time overlaps the next shift segment.'), { code: 'shift_overlaps_next_segment', status: 409 })
  const gate = await mountGate({ states: [missingToday(stale(51, '2026-10-13', { mustClose: true }))], close: { refuse } })
  try {
    await gate.page.waitFor(() => gate.page.text().includes(gate.title('13/10/2026')), 'the must-close modal')
    await gate.page.type(gate.labelled(en.shift_late_reason)[0], 'Forgot to close')
    await gate.page.click(gate.closeButton() as MemoryNode)
    await gate.page.waitFor(() => gate.page.text().includes(en.shift_must_close_ask_admin), 'the inline refusal')
    assert.ok(gate.page.text().includes(en.shift_overlaps_next_segment), 'with the reason, in the pack\'s words')
    assert.ok(gate.page.text().includes(gate.title('13/10/2026')), 'the modal stays')
  } finally {
    await gate.page.unmount()
  }
})

await runTest('the lines read in Khmer', async () => {
  const gate = await mountGate({ states: [missingToday(stale(51, '2026-10-13', { mustClose: true }))], language: 'km' })
  try {
    await gate.page.waitFor(() => gate.page.text().includes(km.shift_must_close_title.replace('{date}', '13/10/2026')), 'the Khmer title')
    for (const key of ['shift_must_close_hint', 'shift_must_close_leave']) assert.ok(gate.page.text().includes(km[key]), key)
    for (const key of ['shift_must_close_title', 'shift_must_close_hint', 'shift_must_close_ask_admin', 'shift_must_close_leave']) {
      assert.notEqual(km[key], en[key], key)
      assert.match(km[key], /[ក-៿]/, key)
    }
    assert.equal(km.shift_must_close_title.includes('{date}'), true)
  } finally {
    await gate.page.unmount()
  }
})

await runTest('the retired "open today\'s shift instead" and "locked" strings are gone from the code and both packs', () => {
  for (const key of ['shift_open_today_instead', 'shift_previous_open_locked']) {
    assert.equal(key in en, false, `${key} left in en`)
    assert.equal(key in km, false, `${key} left in km`)
    assert.equal(gateSource.includes(key), false, `${key} still used by ShiftGate`)
  }
})

// ---- the mutants: the same scenarios against ShiftGate.tsx loaded with ONE rule broken; each must turn its scenario red ---------------------
const OPENER = stale(51, '2026-10-13', { mustClose: true })
const settled = async (gate: Awaited<ReturnType<typeof mountGate>>) => { await gate.page.settle(); return gate.page.text() }
const scenarios: Record<string, (surface: Awaited<ReturnType<typeof createHarness>>) => Promise<void>> = {
  blocked: async (surface) => {
    const gate = await mountGate({ states: [missingToday(OPENER)], surface })
    try { assert.ok((await settled(gate)).includes(gate.title('13/10/2026')), 'the opener is blocked') } finally { await gate.page.unmount() }
  },
  notBlocked: async (surface) => {
    const gate = await mountGate({ states: [missingToday(stale(51, '2026-10-13', { mustClose: false }))], surface })
    try { assert.ok((await settled(gate)).includes(en.shift_register_hint), 'a non-opener registers today') } finally { await gate.page.unmount() }
  },
  noDismiss: async (surface) => {
    const gate = await mountGate({ states: [missingToday(OPENER)], surface })
    try {
      await settled(gate)
      assert.equal(gate.page.findAll((node) => node.tagName === 'BUTTON' && accessibleText(node).trim() === en.close).length, 0, 'no way to dismiss')
    } finally { await gate.page.unmount() }
  },
  staleTab: async (surface) => {
    const refusal = Object.assign(new Error('Close your shift first.'), { code: 'close_previous_shift_first', status: 409, previous_open_shift: OPENER, previous_open_close_before: null })
    const gate = await mountGate({ states: [missingToday(null)], openThrows: refusal, surface })
    try {
      await settled(gate)
      await gate.page.click(gate.buttonByText(en.shift_start) as MemoryNode)
      assert.ok((await settled(gate)).includes(gate.title('13/10/2026')), 'the close form for the returned row')
    } finally { await gate.page.unmount() }
  },
  wayOut: async (surface) => {
    const gate = await mountGate({ states: [missingToday(OPENER)], surface })
    try {
      await settled(gate)
      await gate.page.click(gate.buttonByText(en.shift_must_close_leave) as MemoryNode)
      assert.deepEqual(gate.navigations, ['dashboard'])
    } finally { await gate.page.unmount() }
  },
  leaveByAccess: async (surface) => {
    const salesOnly = await mountGate({ states: [missingToday(OPENER)], openablePages: ['sales', 'pos'], surface })
    try {
      await settled(salesOnly)
      await salesOnly.page.click(salesOnly.buttonByText(en.shift_must_close_leave) as MemoryNode)
      assert.deepEqual(salesOnly.navigations, ['sales'], 'an account without Dashboard leaves to Sales')
    } finally { await salesOnly.page.unmount() }
    const posOnly = await mountGate({ states: [missingToday(OPENER)], openablePages: ['pos'], surface })
    try {
      await settled(posOnly)
      assert.equal(posOnly.buttonByText(en.shift_must_close_leave), undefined, 'no Leave POS when there is nowhere else to go')
    } finally { await posOnly.page.unmount() }
  },
  inlineRefusal: async (surface) => {
    const refuse = Object.assign(new Error('refused'), { code: 'shift_overlaps_next_segment', status: 409 })
    const gate = await mountGate({ states: [missingToday(OPENER)], close: { refuse }, surface })
    try {
      await settled(gate)
      await gate.page.type(gate.labelled(en.shift_late_reason)[0], 'Forgot to close')
      await gate.page.click(gate.closeButton() as MemoryNode)
      assert.ok((await settled(gate)).includes(en.shift_must_close_ask_admin), 'the refusal is shown in the modal')
    } finally { await gate.page.unmount() }
  },
  nextStaleAfterClose: async (surface) => {
    const gate = await mountGate({ states: [missingToday(stale(51, '2026-10-12', { mustClose: true })), missingToday(stale(52, '2026-10-13', { mustClose: true }))], surface })
    try {
      await settled(gate)
      await gate.page.type(gate.labelled(en.shift_late_reason)[0], 'Forgot to close')
      await gate.page.click(gate.closeButton() as MemoryNode)
      assert.ok((await settled(gate)).includes(gate.title('13/10/2026')), 'the next own stale row is asked')
    } finally { await gate.page.unmount() }
  },
}
const mutants: Array<{ name: string; scenario: keyof typeof scenarios; edit: (code: string) => string }> = [
  { name: 'the opener check removed (must_close ignored)', scenario: 'blocked', edit: (code) => code.replace('offered?.must_close === true', 'false') },
  { name: 'a non-opener blocked (any offered row blocks)', scenario: 'notBlocked', edit: (code) => code.replace('offered?.must_close === true', 'offered != null') },
  { name: 'the must-close modal made dismissible', scenario: 'noDismiss', edit: (code) => code.replace('closeAffordance="omitted"', 'closeAffordance="visible"') },
  { name: 'the 409 from /open ignored', scenario: 'staleTab', edit: (code) => code.replace("refused?.code === 'close_previous_shift_first'", 'false') },
  { name: 'no way out of POS', scenario: 'wayOut', edit: (code) => code.replace('navigateTo?.(leavePage)', 'undefined') },
  { name: 'Leave POS always sent to the Dashboard', scenario: 'leaveByAccess', edit: (code) => code.replace('navigateTo?.(leavePage)', "navigateTo?.('dashboard')") },
  { name: 'Leave POS offered with no page to go to', scenario: 'leaveByAccess', edit: (code) => code.replace('{leavePage ? (', '{true ? (') },
  { name: 'a refusal only toasted, not shown in the modal', scenario: 'inlineRefusal', edit: (code) => code.replace('{mustClose && form.failure ? (', '{false ? (') },
  { name: 'no re-read after the close', scenario: 'nextStaleAfterClose', edit: (code) => code.replace(/(setClosedHere\(\(ids\) => \[\.\.\.ids, mustCloseRow\.id\]\)[\s\S]*?)void refresh\(\)/, '$1undefined') },
]
await runTest('control: every mutant scenario is green on the real ShiftGate.tsx', async () => {
  for (const name of Object.keys(scenarios)) await scenarios[name](harness)
})
for (const mutant of mutants) {
  await runTest(`mutant: ${mutant.name} -> the "${mutant.scenario}" scenario goes red`, async () => {
    let planted = false
    const broken = await createHarness({
      localStorage: { businessos_user: JSON.stringify(EMPLOYEE), businessos_read_session: 'read-session-of-sokha' },
      mutateSource: (key, code) => {
        if (!key.endsWith('components/pos/ShiftGate.tsx')) return code
        const edited = mutant.edit(code)
        planted = edited !== code
        return edited
      },
    })
    try {
      let red = false
      try { await scenarios[mutant.scenario](broken) } catch { red = true }
      assert.ok(planted, 'the mutant found its anchor in ShiftGate.tsx')
      assert.ok(red, `the mutant survived: ${mutant.name}`)
    } finally {
      await broken.close()
    }
  })
}

await harness.close()
if (failed) {
  console.error(`${failed} opener-must-close check(s) failed`)
  process.exit(1)
}
console.log('PASS the opener of an earlier open shift must close it first; everyone else is not affected')
