// "Continue with Telegram" in the account sheet of the website: the real CatalogAccountSection, mounted, against a fake Worker. The waits run on
// the harness's clock, so three minutes pass at once.
//
// Run: node tests/portalTelegramSignIn.test.ts
import assert from 'node:assert/strict'
import { act } from 'react'
import { advanceSourceTimers, createHarness, installSteppedClock, type Double, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { resolveStorefrontCopy } from '../src/components/catalog/portalLanguagePacks.ts'
import { storefrontTranslator } from './storefrontCopyScan.ts'

const LINK = 'https://t.me/example_test_bot?start=NOT-A-REAL-token'
const STARTED = { token: 'NOT-A-REAL-token', link: LINK, code: 47, retryAfterMs: 20_000, pollForMs: 180_000 }
const MEMBER = { membershipId: 'W-1', name: 'Sok', email: null }
const still = (retryAfterMs = 20_000) => ({ status: 'waiting', retryAfterMs })
const refusal = (status: number, code?: string) => Object.assign(new Error('server words'), { status, code })

const harness = await createHarness()
const clock = installSteppedClock()
// The harness's page ignores listeners; this test needs the return from Telegram to arrive.
const pageEvents = new EventTarget()
Object.assign(document, { addEventListener: pageEvents.addEventListener.bind(pageEvents), removeEventListener: pageEvents.removeEventListener.bind(pageEvents) })
const wait = (ms: number) => act(async () => { await advanceSourceTimers(ms, clock) })

type Sheet = MountedSurface & { asked: string[]; adopted: () => number; words: () => string; has: (label: string) => boolean; press: (label: string) => Promise<void> }
async function open(worker: { start?: Double; poll?: (call: number) => unknown; devices?: Double; signOutOthers?: Double }, props: Record<string, unknown> = {}, language: 'en' | 'km' = 'en'): Promise<Sheet> {
  const asked: string[] = []
  let polls = 0
  let adopted = 0
  const never = (name: string) => () => { throw new Error(`unexpected call: ${name}`) }
  const t = storefrontTranslator()
  const surface = await harness.mount({
    component: 'components/catalog/CatalogAccountSection.tsx', app: {},
    doubles: {
      'api/portalPublicTransport.ts': {
        startPortalTelegram: async (locale: string, fresh: boolean) => { asked.push(`start ${locale}${fresh ? ' fresh' : ''}`); return (worker.start ?? never('start'))() },
        pollPortalTelegram: async (token: string, attempt: number) => { asked.push(`poll ${token} ${attempt}`); polls += 1; return (worker.poll ?? never('poll'))(polls) },
        getPortalDevices: async () => { asked.push('devices'); return (worker.devices ?? never('devices'))() },
        signOutOtherPortalDevices: async () => { asked.push('sign out others'); return (worker.signOutOthers ?? never('sign out others'))() },
      },
    },
    props: {
      copy: (key: string, fallback = '', fallbackKm = fallback) => resolveStorefrontCopy(language, t, key, fallback, fallbackKm),
      account: null, ready: true, busy: false, error: '', signIn: async () => true, signUp: async () => true, signOut() {}, clearError() {},
      cartCount: 0, wishlistCount: 0, consentLocale: language, adoptTelegramSession: async () => { adopted += 1; return true }, ...props,
    },
  })
  const has = (label: string) => surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent.trim() === label).length > 0
  return Object.assign(surface, { asked, adopted: () => adopted, words: () => surface.text().replace(/\s+/g, ' '), has, press: (label: string) => surface.click(surface.button(label)) })
}
const polls = (sheet: Sheet) => sheet.asked.filter((call) => call.startsWith('poll')).length
const inputs = (sheet: Sheet) => sheet.findAll((node) => node.tagName === 'INPUT').length

let failed = 0
async function check(name: string, run: () => Promise<void>) {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.log(`FAIL ${name}: ${(error as Error).stack}`) }
}

await check('off: the sheet asks nothing and shows nothing of Telegram, signed out or in', async () => {
  for (const account of [null, MEMBER]) {
    const sheet = await open({}, { adoptTelegramSession: undefined, account })
    assert.doesNotMatch(sheet.words(), /Telegram|Devices/)
    assert.deepEqual(sheet.asked, [])
    await sheet.unmount()
  }
})

await check('one button, the policies beside it, and the password form one visible tap away', async () => {
  const sheet = await open({})
  assert.ok(sheet.has('Continue with Telegram'))
  assert.match(sheet.words(), /By continuing, I confirm I am 16 or older and accept the Terms & Conditions and Privacy Policy\./)
  assert.equal(inputs(sheet), 0, 'no field and no box to tick')
  await sheet.press('Use password')
  sheet.find((node) => node.getAttribute('autocomplete') === 'current-password' || node.getAttribute('autoComplete') === 'current-password', 'password field')
  await sheet.press('Continue with Telegram')
  assert.equal(inputs(sheet), 0)
  assert.deepEqual(sheet.asked, [])
  await sheet.unmount()
})

await check('start, wait, signed in: the number, the link, and the account is read once', async () => {
  const sheet = await open({ start: () => STARTED, poll: (call) => (call < 3 ? still() : { status: 'signed_in' }) })
  await sheet.press('Continue with Telegram')
  assert.match(sheet.words(), /47Tap this number in Telegram/)
  const link: MemoryNode = sheet.find((node) => node.tagName === 'A' && /Open Telegram/.test(node.textContent), 'link to Telegram')
  assert.deepEqual([link.getAttribute('href'), link.getAttribute('rel')], [LINK, 'noopener noreferrer'])
  assert.deepEqual(sheet.asked, ['start en'], 'not asked before the time the Worker gave')
  await wait(60_000)
  assert.deepEqual(sheet.asked, ['start en', 'poll NOT-A-REAL-token 1', 'poll NOT-A-REAL-token 2', 'poll NOT-A-REAL-token 3'])
  assert.equal(sheet.adopted(), 1)
  await wait(600_000)
  assert.equal(polls(sheet), 3, 'nothing is asked after the end')
  await sheet.unmount()
})

await check('coming back from Telegram asks at once, and never twice at the same time', async () => {
  const sheet = await open({ start: () => STARTED, poll: () => still() })
  await sheet.press('Continue with Telegram')
  await act(async () => { for (let i = 0; i < 3; i += 1) pageEvents.dispatchEvent(new Event('visibilitychange')) })
  assert.equal(polls(sheet), 1)
  await wait(20_000)
  assert.equal(polls(sheet), 2, 'one wait goes on, not two')
  await sheet.unmount()
  await wait(600_000)
  assert.equal(polls(sheet), 2, 'closing the sheet stops the asking')
})

await check('after three minutes the asking stops, and one button goes on', async () => {
  const sheet = await open({ start: () => STARTED, poll: () => still() })
  await sheet.press('Continue with Telegram')
  await wait(900_000)
  assert.equal(polls(sheet), 9)
  await sheet.press('Check again')
  await wait(20_000)
  assert.equal(polls(sheet), 10)
  await wait(900_000)
  assert.ok(sheet.has('Check again'))
  const rested = polls(sheet)
  await act(async () => { pageEvents.dispatchEvent(new Event('visibilitychange')) })
  await wait(20_000)
  assert.equal(polls(sheet), rested + 1, 'coming back to a resting page goes on without a tap')
  await sheet.press('Cancel')
  assert.ok(sheet.has('Continue with Telegram'))
  await wait(900_000)
  assert.equal(polls(sheet), rested + 1)
  await sheet.press('Continue with Telegram')
  assert.deepEqual(sheet.asked.filter((call) => call.startsWith('start')), ['start en', 'start en fresh'], 'after Cancel another number')
  await sheet.unmount()
})

await check('an old sign-in, no connection, too many tries and the pause each say what to do', async () => {
  const old = await open({ start: () => STARTED, poll: (call) => { if (call === 1) throw new TypeError('Failed to fetch'); return { status: 'restart' } } })
  await old.press('Continue with Telegram')
  await wait(40_000)
  assert.match(old.words(), /This sign-in has ended\. Press the button again\./)
  assert.deepEqual([polls(old), old.adopted()], [2, 0], 'a dropped connection is not an answer')
  await old.unmount()
  for (const [error, words] of [[refusal(429, 'rate_limited'), /Too many tries\. Wait one minute\./], [refusal(429, 'request_rate_limited'), /The website is busy\. Try again in one minute\./], [refusal(503, 'portal_telegram_paused'), /paused until 07:00/], [refusal(500), /Something went wrong/]] as const) {
    const sheet = await open({ start: () => { throw error } })
    await sheet.press('Continue with Telegram')
    assert.match(sheet.words(), words)
    assert.doesNotMatch(sheet.words(), /server words/)
    sheet.find((node) => node.getAttribute('role') === 'alert', 'alert')
    assert.ok(sheet.has('Continue with Telegram'))
    await sheet.unmount()
  }
})

await check('signed in, but the account could not be read: said so, and the button is back', async () => {
  const sheet = await open({ start: () => STARTED, poll: () => ({ status: 'signed_in' }) }, { adoptTelegramSession: async () => false })
  await sheet.press('Continue with Telegram')
  await wait(20_000)
  assert.match(sheet.words(), /Something went wrong/)
  assert.ok(sheet.has('Continue with Telegram'))
  await sheet.unmount()
})

await check('Khmer: every word of it', async () => {
  const sheet = await open({ start: () => STARTED }, {}, 'km')
  const latin = () => sheet.words().replace(/Telegram/g, '').match(/[A-Za-z]{2,}/g)
  assert.equal(latin(), null, sheet.words())
  await sheet.press('បន្តជាមួយ Telegram')
  assert.deepEqual(sheet.asked, ['start km'])
  assert.equal(latin(), null, sheet.words())
  await sheet.unmount()
})

await check('a visitor on another language reads the policies in English, and English is recorded', async () => {
  const sheet = await open({ start: () => STARTED }, { consentLocale: 'zh-CN' })
  await sheet.press('Continue with Telegram')
  assert.deepEqual(sheet.asked, ['start en'])
  await sheet.unmount()
})

await check('a picture to scan on a computer, none on a phone', async () => {
  const page = window as unknown as { matchMedia: unknown }
  const phone = page.matchMedia
  for (const computer of [false, true]) {
    if (computer) page.matchMedia = () => ({ matches: true })
    const sheet = await open({ start: () => STARTED })
    await sheet.press('Continue with Telegram')
    const pictures = () => sheet.findAll((node) => node.tagName === 'IMG')
    if (computer) await sheet.waitFor(() => pictures().length === 1, 'the picture to scan')
    assert.equal(pictures().length, computer ? 1 : 0)
    if (computer) assert.match(String(pictures()[0].getAttribute('src')), /^data:image\/png;base64,/)
    await sheet.unmount()
  }
  page.matchMedia = phone
})

await check('signed in: how many devices, and one button for the others', async () => {
  // The button stands there whatever the count says, or if it could not be read.
  for (const [devices, shown] of [[() => ({ count: 1 }), /DevicesSign out others1/], [() => { throw refusal(500) }, /DevicesSign out others(?!\d)/]] as const) {
    const one = await open({ devices, signOutOthers: () => ({ revoked: 0 }) }, { account: MEMBER })
    assert.match(one.words(), shown)
    await one.press('Sign out others')
    assert.match(one.words(), /Sign out others1.*Other devices are signed out\./)
    await one.unmount()
  }
  let tries = 0
  const three = await open({ devices: () => ({ count: 3 }), signOutOthers: () => { tries += 1; if (tries === 1) throw refusal(500); return { revoked: 2 } } }, { account: MEMBER })
  await three.press('Sign out others')
  assert.match(three.words(), /3Something went wrong/)
  await three.press('Sign out others')
  assert.match(three.words(), /Sign out others1.*Other devices are signed out\./)
  await three.unmount()
})

clock.restore()
await harness.close()
if (failed) process.exitCode = 1
