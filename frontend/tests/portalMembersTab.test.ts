// Contacts > Members and the "Continue with Telegram" switch of the Website Editor: the real components, mounted, against a fake Worker.
//
// Run: node tests/portalMembersTab.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { advanceSourceTimers, createHarness, installSteppedClock, type MountedSurface } from './mountedComponentHarness.ts'
import { getHubDestinations } from '../src/components/shared/hubNavigation.ts'

const pack = (language: string) => JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>
const PACKS = { en: pack('en'), km: pack('km') }
const SWITCH = 'customer_portal_telegram_signin_enabled'

type Member = Record<string, unknown> & { id: number; version: number }
const member = (fields: Record<string, unknown> = {}): Member => ({
  id: 5, memberCode: 'W-7KQ4-M9XD', name: 'Sokha', phone: '012345678', status: 'active', version: 1, createdAt: '2026-12-20T03:00:00.000Z',
  lastSeenAt: '2026-12-27T03:00:00.000Z', phoneProvedAt: '2026-12-20T03:00:00.000Z', telegram: true, customer: null, suggestions: [], ...fields,
})
const CUSTOMER = { id: 701, name: 'Sokha Chan', number: 'LC-9701' }

const harness = await createHarness()
let failed = 0
async function check(name: string, run: () => Promise<void> | void) {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.log(`FAIL ${name}: ${(error as Error).stack}`) }
}
const words = (surface: MountedSurface) => surface.text().replace(/\s+/g, ' ')
const has = (surface: MountedSurface, label: string) => surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent.trim() === label).length > 0
/** The confirm window's own button stands last on the page. */
const agree = async (surface: MountedSurface, label: string) => {
  const buttons = surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent.trim() === label)
  await surface.click(buttons[buttons.length - 1])
}

async function openTab(members: Member[], options: { tier?: string; language?: 'en' | 'km'; change?: (sent: { member: Member; action: string; more: Record<string, unknown> }) => unknown; list?: (...args: unknown[]) => unknown; events?: unknown[] } = {}) {
  const lists: unknown[][] = []
  const changes: Array<{ id: number; version: number; action: string; more: Record<string, unknown> }> = []
  const notices: string[] = []
  const t = (key: string) => PACKS[options.language ?? 'en'][key] ?? key
  const surface = await harness.mount({
    component: 'components/contacts/MembersTab.tsx',
    app: { t, getPermissionTier: () => options.tier ?? 'full', can: () => (options.tier ?? 'full') === 'full', navigateTo() {} },
    props: { t, notify: (message: string) => { notices.push(message) } },
    doubles: {
      'api/portalMembersTransport.ts': {
        getPortalMembers: async (...args: unknown[]) => { lists.push(args); return options.list ? options.list(...args) : { items: members, more: false } },
        getPortalMemberHistory: async () => ({ items: options.events ?? [], devices: 2 }),
        changePortalMember: async (sent: Member, action: string, more: Record<string, unknown>) => { changes.push({ id: sent.id, version: sent.version, action, more }); return options.change!({ member: sent, action, more }) },
      },
    },
  })
  return Object.assign(surface, { lists, changes, notices })
}

await check('the section exists only once the switch has been used, for whoever may see contacts', () => {
  const ids = (settings: Record<string, unknown> | undefined, tier = 'full') => getHubDestinations('contacts', { getPermissionTier: () => tier, hasPermission: () => true, settings }).map((item) => item.id)
  assert.deepEqual(ids(undefined), ['customers', 'suppliers', 'delivery', 'duplicates'])
  assert.deepEqual(ids({}), ['customers', 'suppliers', 'delivery', 'duplicates'])
  for (const value of ['true', 'false']) assert.deepEqual(ids({ [SWITCH]: value }), ['customers', 'suppliers', 'delivery', 'members', 'duplicates'])
  assert.deepEqual(ids({ [SWITCH]: 'true' }, 'none'), [])
})

await check('link from the row: one tap, one question, and the row shows the customer', async () => {
  const tab = await openTab([member({ suggestions: [CUSTOMER] })], { change: ({ member: sent }) => ({ member: { ...sent, version: 2, customer: CUSTOMER, suggestions: [] } }) })
  await tab.click(tab.button('Link'))
  assert.match(words(tab), /Sokha Chan · LC-9701/)
  assert.deepEqual(tab.changes, [], 'nothing before the answer')
  await agree(tab, 'Link')
  assert.deepEqual(tab.changes, [{ id: 5, version: 1, action: 'link', more: { customerId: 701, note: '' } }])
  assert.equal(has(tab, 'Link'), false)
  assert.match(words(tab), /Sokha.*012345678.*Sokha Chan · LC-9701/)
  await tab.unmount()
})

await check('several customers with the number: the choice is made in the window, not in the row', async () => {
  const tab = await openTab([member({ suggestions: [CUSTOMER, { id: 702, name: 'Same Phone', number: 'LC-9702' }] })], { change: ({ member: sent }) => ({ member: sent }) })
  assert.equal(has(tab, 'Link'), false)
  await tab.click(tab.button('Sokha'))
  const buttons = tab.findAll((node) => node.tagName === 'BUTTON' && node.textContent.trim() === 'Link')
  assert.equal(buttons.length, 2)
  await tab.click(buttons[1])
  await agree(tab, 'Link')
  assert.equal(tab.changes[0].more.customerId, 702)
  await tab.unmount()
})

await check('the window: the facts, the note that goes with an action, the history', async () => {
  const events = [{ id: 1, action: 'link', userName: 'sok', note: 'at the till', createdAt: '2026-12-21T03:00:00.000Z', customerBefore: null, customerAfter: 'Sokha Chan' }]
  const tab = await openTab([member({ customer: CUSTOMER })], { events, change: ({ member: sent }) => ({ member: { ...sent, version: 2, status: 'suspended' } }) })
  await tab.click(tab.button('Sokha'))
  assert.match(words(tab), /Member IDW-7KQ4-M9XD.*Phone proved by Telegram.*Signs in withTelegram.*Devices2/)
  assert.match(words(tab), /Link: Sokha Chan.*sok · at the till/)
  for (const label of ['Unlink', 'Pause', 'New Telegram', 'Close account']) assert.ok(has(tab, label), label)
  await tab.type(tab.field('member_note'), 'asked by phone')
  await tab.click(tab.button('Pause'))
  await agree(tab, 'Pause')
  assert.deepEqual(tab.changes, [{ id: 5, version: 1, action: 'pause', more: { customerId: undefined, note: 'asked by phone' } }])
  assert.ok(has(tab, 'Resume'))
  assert.match(words(tab), /Paused/)
  await tab.unmount()
})

await check('no is no, and a change made by somebody else is said and read again', async () => {
  const tab = await openTab([member()], { change: () => { throw Object.assign(new Error('server words'), { status: 409, code: 'member_changed' }) } })
  await tab.click(tab.button('Sokha'))
  await tab.click(tab.button('Close account'))
  await tab.click(tab.button('Cancel'))
  assert.deepEqual(tab.changes, [])
  await tab.click(tab.button('Pause'))
  await agree(tab, 'Pause')
  assert.deepEqual(tab.notices, ['This member has changed. Look again.'])
  assert.equal(tab.lists.length, 2)
  await tab.unmount()

  // The answer was lost after the change was made: nothing is claimed, and the list shows what is true.
  let saved = false
  const lost = await openTab([], { list: () => ({ items: [member(saved ? { status: 'suspended', version: 2 } : {})], more: false }), change: () => { saved = true; throw new TypeError('Failed to fetch') } })
  await lost.click(lost.button('Sokha'))
  await lost.click(lost.button('Pause'))
  await agree(lost, 'Pause')
  assert.deepEqual(lost.notices, ['This did not work. Check the member and try again.'])
  assert.ok(has(lost, 'Resume'), 'the member is shown as paused')
  await lost.unmount()
})

await check('New Telegram names the number that will count: the one in Contacts, else the own one', async () => {
  const tab = await openTab([member({ customer: { ...CUSTOMER, phone: '012777666' } })], {
    change: ({ member: sent }) => ({ member: { ...sent, version: 2, telegram: false, phone: '012777666' } }),
  })
  await tab.click(tab.button('Sokha'))
  await tab.click(tab.button('New Telegram'))
  assert.match(words(tab), /First check who the person is\..*012777666/)
  await agree(tab, 'New Telegram')
  assert.doesNotMatch(words(tab), /Phone proved by Telegram/, 'the new number is not proved yet')
  assert.match(words(tab), /Signs in withNew Telegram/)
  await tab.unmount()

  const taken = await openTab([member()], { change: () => { throw Object.assign(new Error('server words'), { status: 409, code: 'member_phone_taken' }) } })
  await taken.click(taken.button('Sokha'))
  await taken.click(taken.button('New Telegram'))
  await agree(taken, 'New Telegram')
  assert.deepEqual(taken.notices, ['Another member has this phone number. Check the number in Contacts, or close that account first.'])
  await taken.unmount()
})

await check('who may only look sees no action; a closed member has none', async () => {
  const viewer = await openTab([member({ suggestions: [CUSTOMER] })], { tier: 'view' })
  assert.equal(has(viewer, 'Link'), false)
  await viewer.click(viewer.button('Sokha'))
  for (const label of ['Link', 'Pause', 'New Telegram', 'Close account']) assert.equal(has(viewer, label), false, label)
  await viewer.unmount()
  const closed = await openTab([member({ status: 'closed', phone: null, telegram: false })])
  await closed.click(closed.button('Sokha'))
  for (const label of ['Pause', 'Resume', 'New Telegram', 'Close account']) assert.equal(has(closed, label), false, label)
  await closed.unmount()
})

await check('a failed read is said with a way on, and more members are added below', async () => {
  let call = 0
  const tab = await openTab([], { list: (...args) => { call += 1; if (call === 1) throw new Error('server words'); return { items: [member({ id: Number(args[2]), name: `Member ${args[2]}` })], more: args[2] === 1 } } })
  assert.match(words(tab), /Members were not loaded\. Try again\./)
  await tab.click(tab.button('Retry'))
  await tab.click(tab.button('Load more'))
  assert.match(words(tab), /Member 1.*Member 2/)
  assert.equal(has(tab, 'Load more'), false)
  assert.deepEqual(tab.lists.map((args) => args[2]), [1, 1, 2])
  await tab.unmount()
})

await check('Khmer: no English word is left', async () => {
  const tab = await openTab([member({ name: 'សុខា', customer: { id: 1, name: 'សុខា', number: null } })], { language: 'km' })
  await tab.click(tab.button('សុខា'))
  assert.equal(words(tab).replace(/Telegram|W-7KQ4-M9XD/g, '').match(/[A-Za-z_]{3,}/g), null, words(tab))
  await tab.unmount()
})

async function openPanel(answers: { status: Record<string, unknown>; connect?: Record<string, unknown>; proof?: Record<string, unknown> }, { settings = {}, admin = true }: { settings?: Record<string, unknown>; admin?: boolean } = {}) {
  const saved: unknown[] = []
  let asked = 0
  const t = (key: string) => PACKS.en[key] ?? key
  const surface = await harness.mount({
    component: 'components/catalog/editor/TelegramSignInPanel.tsx',
    app: { t, settings, user: admin ? { id: 1, role_code: 'admin', permissions: { all: true } } : { id: 2, permissions: { customer_portal: true } }, saveSettings: async (updates: unknown) => { saved.push(updates); return { success: true } } },
    doubles: {
      'api/portalTransport.ts': {
        getPortalTelegramSetup: async () => { asked += 1; return answers.status }, connectPortalTelegram: async () => { if (!answers.connect) throw new Error('server words'); return answers.connect },
        getPortalTelegramTry: async () => answers.proof ?? { tried: true, switch: (settings[SWITCH] as string | undefined) ?? null, step: null }, startPortalTelegramTry: async () => ({ link: 'https://t.me/example_test_bot?start=NOT-A-REAL', expiresInSeconds: 900 }),
      },
      'components/catalog/telegram/PortalTelegramSignIn.tsx': { PhoneCode: () => null },
    },
  })
  return Object.assign(surface, { saved, asked: () => asked, box: () => surface.find((node) => node.getAttribute('id') === 'portal-telegram-signin', 'switch') })
}
const reactProps = (node: object) => (node as Record<string, Record<string, unknown>>)[Object.keys(node).find((key) => key.startsWith('__reactProps')) as string]

await check('the editor: connect first, then the switch; the switch saves its own key only', async () => {
  const connected = { state: 'connected', bot: 'example_test_bot', since: '2026-12-28T03:00:00.000Z', lastErrorAt: null }
  const panel = await openPanel({ status: { state: 'not_connected' }, connect: connected })
  assert.match(words(panel), /The bot is not connected yet\./)
  assert.equal(reactProps(panel.box()).disabled, true, 'no customer meets a dead button')
  await panel.click(panel.button('Connect'))
  assert.match(words(panel), /Connected to example_test_bot since .*2026/, 'the owner sees at once whether it is the right bot')
  assert.equal(reactProps(panel.box()).disabled, false)
  await panel.call(panel.box(), 'onChange', [{ target: { checked: true } }])
  assert.deepEqual(panel.saved, [{ [SWITCH]: 'true' }])
  await panel.unmount()
})

await check('the editor: off is always possible, every state has words, and Telegram silent is said', async () => {
  for (const state of ['not_connected', 'not_ready', 'staff_bot', 'used_elsewhere', 'other_bot', 'unreachable']) {
    const panel = await openPanel({ status: { state, bot: 'example_test_bot' } }, { settings: { [SWITCH]: 'true' } })
    assert.doesNotMatch(words(panel), /tg_signin|\{bot\}|\{date\}/, state)
    assert.equal(reactProps(panel.box()).disabled, false, state)
    await panel.unmount()
  }
  const failing = await openPanel({ status: { state: 'not_connected', bot: 'example_test_bot' } })
  await failing.click(failing.button('Connect'))
  assert.match(words(failing), /Telegram did not answer\. Try again\./)
  await failing.unmount()
  const erring = await openPanel({ status: { state: 'connected', bot: 'b', since: '2026-12-19T00:00:00.000Z', lastErrorAt: '2026-12-20T03:00:00.000Z' } })
  assert.match(words(erring), /Last error: /)
  await erring.unmount()
})

await check('the editor: no switching on before a try; what the try found is said', async () => {
  const connected = { state: 'connected', bot: 'example_test_bot', since: '2026-12-28T03:00:00.000Z', lastErrorAt: null }
  for (const [proof, said] of [
    [{ tried: false, switch: null, step: null }, /Try it first\./],
    [{ tried: false, switch: null, step: 'no-mark' }, /Telegram sent no mark\. Sign-in stays off\./],
    [{ tried: false, switch: null, step: 'card-passes' }, /An old card looks like a new one\. Sign-in stays off\./],
    [{ tried: true, switch: 'false', step: 'done' }, /The try worked\. You turned this off; turn it on here\./],
  ] as const) {
    const panel = await openPanel({ status: connected, proof })
    assert.match(words(panel), said)
    assert.equal(reactProps(panel.box()).disabled, !proof.tried, said.source)
    await panel.click(panel.button('Try'))
    assert.match(words(panel), /Open Telegram/)
    await panel.unmount()
  }
})

await check('the editor: not an administrator, no panel and no question to the Worker', async () => {
  const panel = await openPanel({ status: { state: 'connected' } }, { admin: false })
  assert.equal(words(panel).trim(), '')
  assert.equal(panel.asked(), 0)
  await panel.unmount()
})

await check('the editor: the waiting for a try ends on the Worker\'s last word, or when the try runs out, and then asks no more', async () => {
  for (const ending of ['done', 'ran out']) {
    let reads = 0
    const proof = { tried: true, switch: null, step: null as string | null }
    const panel = await openPanel({ status: { state: 'connected', bot: 'example_test_bot', since: '2026-12-28T03:00:00.000Z' }, proof })
    const opened = () => panel.findAll((node) => node.tagName === 'A' && String(node.getAttribute('href')).startsWith('https://t.me/')).length
    Object.defineProperty(proof, 'tried', { get: () => { reads += 1; return true }, configurable: true })
    await panel.click(panel.button(PACKS.en.tg_signin_try))
    assert.equal(opened(), 1, 'waiting')
    const clock = installSteppedClock()
    try {
      if (ending === 'done') proof.step = 'done'
      await act(async () => { await advanceSourceTimers(ending === 'done' ? 3_000 : 903_000, clock) })
      await panel.settle()
      assert.equal(opened(), 0, `${ending}: the waiting is over`)
      const after = reads
      assert.ok(after > 0, 'control: the try was read while waiting')
      await act(async () => { await advanceSourceTimers(60_000, clock) })
      assert.equal(reads, after, `${ending}: nothing asks any more`)
    } finally { clock.restore() }
    await panel.unmount()
  }
})

await harness.close()
if (failed) process.exitCode = 1
