'use strict'
// Every way in and every visit of a customer writes the account's last use, at most once a day. Closed and paused accounts stay as they are.
// Runs the whole Worker on SQLite with every migration. Prints the rows each step changed.
// Run: node scripts/test-portal-last-use-pure.cjs [--root <another checkout's cloudflare folder>]
const assert = require('node:assert/strict')
const { createSigninWorld, person } = require('./harness/telegram-signin-world.cjs')

const rootAt = process.argv.indexOf('--root')
const SOURCE_ROOT = rootAt > 0 ? process.argv[rootAt + 1] : undefined
const DAY = 86400
const SIGNUP = '/api/portal/auth/signup'
const SIGNIN = '/api/portal/auth/signin'
const PASSWORD = 'NOT-A-REAL-member-password-1'
const PHONE = '012 345 678'
const OLD = '2020-01-01T00:00:00.000Z'

const seen = (w) => w.rows('SELECT last_seen_at FROM portal_accounts ORDER BY id')[0].last_seen_at
const forget = (w, value = OLD) => w.raw.prepare('UPDATE portal_accounts SET last_seen_at = ?').run(value)
const fresh = (value) => value !== null && Date.now() - Date.parse(value) < 60000
const table = []
const note = (step, written) => table.push(`${step}: ${written}`)

async function signup(w) {
  const browser = w.browser()
  const answer = await browser.post(SIGNUP, { name: 'Test Member', phone: PHONE, password: PASSWORD, consent: true, ageConfirmed: true, consentLocale: 'en' })
  assert.equal(answer.status, 200, answer.text)
  return browser
}
const signin = async (w) => {
  const browser = w.browser()
  const answer = await browser.post(SIGNIN, { identifier: 'Test Member', phone: PHONE, password: PASSWORD, consent: true, ageConfirmed: true, consentLocale: 'en' })
  return { browser, answer }
}

const checks = {}

checks['password sign-up writes the last use'] = async (w) => {
  const { written } = await w.measure(() => signup(w))
  note('password sign-up', written)
  assert.ok(fresh(seen(w)), `last use after sign-up: ${seen(w)}`)
}

checks['password sign-in writes it, once a day'] = async (w) => {
  await signup(w)
  forget(w)
  const first = await w.measure(() => signin(w))
  assert.equal(first.value.answer.status, 200, first.value.answer.text)
  note('password sign-in, last use old', first.written)
  assert.ok(fresh(seen(w)), `last use after sign-in: ${seen(w)}`)
  const stamp = seen(w)
  w.later(3600)
  const again = await w.measure(() => signin(w))
  note('password sign-in, same day', again.written)
  assert.equal(seen(w), stamp, 'the second sign-in of a day writes no new time')
}

checks['a visit writes it at most once a day'] = async (w) => {
  const browser = await signup(w)
  forget(w)
  const first = await w.measure(() => browser.me())
  note('first visit of a day', first.written)
  assert.ok(first.value.account, 'signed in')
  assert.ok(fresh(seen(w)), `last use after a visit: ${seen(w)}`)
  const stamp = seen(w)
  const again = await w.measure(() => browser.me())
  note('next visit', again.written)
  assert.equal(again.written, 0)
  w.later(DAY - 60)
  await browser.me()
  assert.equal(seen(w), stamp, 'not before a day is over')
  w.later(120)
  await browser.me()
  assert.notEqual(seen(w), stamp, 'a day later it is written again')
}

checks['a time nobody can read is written over'] = async (w) => {
  const browser = await signup(w)
  for (const value of [null, 'never', '2020-01-01 00:00:00']) {
    forget(w, value)
    await browser.me()
    assert.ok(fresh(seen(w)), `from ${value}: ${seen(w)}`)
  }
}

checks['a visit that has to agree again still counts'] = async (w) => {
  const browser = await signup(w)
  forget(w)
  w.raw.prepare("UPDATE portal_accounts SET consent_version = 'old'").run()
  w.raw.prepare('UPDATE portal_sessions SET last_seen_at = ?').run(OLD)
  const visit = await w.measure(() => browser.get('/api/portal/auth/me'))
  note('visit that must agree again', visit.written)
  assert.equal(visit.value.status, 428)
  assert.ok(fresh(seen(w)), `account: ${seen(w)}`)
  assert.ok(fresh(w.rows('SELECT last_seen_at FROM portal_sessions')[0].last_seen_at), 'the sign-in too')
}

checks['Telegram: joining and confirming write it (already did: a guard)'] = async (w) => {
  const sokha = person(5550001)
  const join = await w.measure(async () => {
    const browser = w.browser()
    const { token } = await browser.start()
    await w.telegram(sokha.presses(token))
    await w.telegram(sokha.shares('+855 12 345 678'))
    assert.deepEqual(await browser.poll(), { status: 'signed_in' })
  })
  note('Telegram join and collect', join.written)
  assert.ok(fresh(seen(w)), `after joining: ${seen(w)}`)
  forget(w)
  const member = await w.measure(async () => {
    const browser = w.browser()
    const started = await browser.start()
    const question = (await w.telegram(sokha.presses(started.token))).json
    const button = question.reply_markup.inline_keyboard[0].find((each) => each.text === String(started.code)).callback_data
    await w.telegram(sokha.taps(button))
    assert.deepEqual(await browser.poll(), { status: 'signed_in' })
  })
  note('Telegram member sign-in and collect', member.written)
  assert.ok(fresh(seen(w)), `after collecting: ${seen(w)}`)
}

checks['a paused or closed account is left as it was'] = async (w) => {
  const browser = await signup(w)
  for (const status of ['suspended', 'closed']) {
    forget(w)
    w.raw.prepare('UPDATE portal_accounts SET status = ?').run(status)
    const visit = await w.measure(() => browser.me())
    assert.equal(visit.value.account, null, status)
    assert.equal((await signin(w)).answer.status, 401, status)
    assert.equal(seen(w), OLD, status)
  }
}

async function main() {
  const world = await createSigninWorld({}, SOURCE_ROOT)
  let failed = 0
  for (const [name, check] of Object.entries(checks)) {
    try {
      await world.run(check, { settings: { customer_portal_signup_enabled: 'true' } })
      console.log(`PASS ${name}`)
    } catch (error) {
      failed += 1
      console.log(`FAIL ${name}: ${String(error.message).split('\n')[0]}`)
    }
  }
  console.log(`rows changed -- ${table.join(' | ')}`)
  console.log(`${Object.keys(checks).length - failed} of ${Object.keys(checks).length} passed`)
  process.exitCode = failed ? 1 : 0
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
