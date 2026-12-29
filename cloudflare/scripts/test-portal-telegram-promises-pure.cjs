'use strict'
// What the shop's policies promise about signing in with Telegram, held against the real Worker (the sentences themselves:
// frontend/tests/portalLegalTelegram.test.ts). "No advertising through the bot" is held by test-portal-telegram-setup-pure.cjs.
// The last part plants one fault at a time and expects the check of that name to fail.
// Run: node scripts/test-portal-telegram-promises-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createSigninWorld, person } = require('./harness/telegram-signin-world.cjs')

const SOKHA = 5550001
const PHONE = '+855 12 345 678'
const STORED_PHONE = '012345678'

const says = (answer, text) => { assert.equal(answer.status, 200, answer.text); assert.match(answer.json.text, text); return answer.json }
const rightButton = (reply, code) => reply.reply_markup.inline_keyboard[0].find((button) => button.text === String(code)).callback_data

/** The tables in which any of these texts stands, wherever it is. */
function tablesWith(w, texts) {
  const tables = w.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite!_%' ESCAPE '!'").map((row) => row.name)
  assert.ok(tables.includes('portal_accounts') && tables.length > 50, 'control: the whole database is searched')
  return tables.filter((table) => { const all = JSON.stringify(w.rows(`SELECT * FROM "${table}"`)); return texts.some((text) => all.includes(text)) })
}
/** Two days of the timed jobs, at the pace they have in the shop. */
async function twoDays(w) {
  for (let quarter = 0; quarter < 2 * 24 * 4; quarter += 1) { w.later(15 * 60); await w.cron('*/15 * * * *') }
}
async function join(w, who, phone = PHONE) {
  const browser = w.browser()
  const { token } = await browser.start()
  says(await w.telegram(who.presses(token)), /share your phone number/)
  says(await w.telegram(who.shares(phone)), /Done/)
  assert.deepEqual(await browser.poll(), { status: 'signed_in' })
  return browser
}

const checks = {}

checks['kept with the account: phone, Telegram name, Telegram number, the agreement; what is written to the bot is not kept'] = async (w) => {
  const sokha = person(SOKHA, { first_name: 'Sokha' })
  says(await w.telegram(sokha.writes('NOT-KEPT my other number is 099888777')), /./)
  await join(w, sokha)
  assert.equal((await w.telegram(sokha.writes('NOT-KEPT thank you'))).status, 200)
  const [kept] = w.rows('SELECT name, phone, telegram_user_id, consent_version, consent_at, email, password_hash FROM portal_accounts')
  assert.deepEqual([kept.name, kept.phone, kept.telegram_user_id], ['Sokha', STORED_PHONE, SOKHA])
  assert.match(kept.consent_version, /^portal-legal-\d{4}-\d{2}-\d{2}$/)
  assert.ok(kept.consent_at)
  assert.deepEqual([kept.email, kept.password_hash], [null, null])
  assert.deepEqual(tablesWith(w, ['NOT-KEPT', '099888777']), [])
  assert.deepEqual(tablesWith(w, [String(SOKHA)]), ['portal_accounts'], 'the Telegram number stands with the account and nowhere else')
  assert.ok(!w.logs.join('\n').includes('NOT-KEPT'))
}

checks['Telegram is told nothing about the list or the purchases'] = async (w) => {
  const sokha = person(SOKHA, { first_name: 'Sokha' })
  await join(w, sokha) // a Worker that has just started looks after the shop's tables once; that is not the bot asking
  const { calls } = await w.measure(async () => {
    await join(w, person(5550003), '+855 12 345 679')
    const { token, code } = await w.browser().start()
    const question = says(await w.telegram(sokha.presses(token)), /^Sign in to the Example Shop website as Sokha\?/)
    says(await w.telegram(sokha.taps(rightButton(question, code))), /Signed in/)
  })
  const asked = calls.flat().join('\n')
  assert.match(asked, /portal_accounts/, 'control: the statements are seen')
  assert.doesNotMatch(asked, /wishlist_json|cart_json|\bsales\b|\bsale_items\b|\bproducts\b/)
}

checks['a sign-in that was not finished is gone within 2 days'] = async (w) => {
  const [sokha, stopped] = [person(SOKHA, { first_name: 'Sokha' }), person(5550002, { first_name: 'Stopped-Halfway' })]
  await join(w, sokha)
  // One person never shares the number; one member says yes in Telegram and never goes back to the website.
  says(await w.telegram(stopped.presses((await w.browser().start()).token)), /share your phone number/)
  const { token, code } = await w.browser().start()
  says(await w.telegram(sokha.taps(rightButton(says(await w.telegram(sokha.presses(token)), /as Sokha\?/), code))), /Signed in/)
  assert.deepEqual(tablesWith(w, [String(stopped.id)]), ['portal_telegram_pending'])
  const unfinished = () => w.rows("SELECT COUNT(*) AS n FROM portal_sessions WHERE token_hash LIKE 'tg1:%'")[0].n
  assert.equal(unfinished(), 1)
  await twoDays(w)
  assert.deepEqual(tablesWith(w, [String(stopped.id), 'Stopped-Halfway']), [])
  assert.equal(unfinished(), 0)
  assert.equal(w.rows('SELECT COUNT(*) AS n FROM portal_sessions')[0].n, 1, 'the finished sign-in stays')
}

checks['the waiting cookie: 10 minutes, no script reads it, gone when signed in'] = async (w) => {
  const sokha = person(SOKHA)
  const browser = w.browser()
  const answer = await browser.post('/api/portal/auth/telegram/start', { acceptTerms: true, ageConfirmed: true, locale: 'en' })
  assert.deepEqual(answer.cookies.map((line) => line.split('=')[0]), ['bos_portal_tg'], 'the start sets this cookie and no other')
  const attributes = answer.cookies[0].split('; ').slice(1).map((each) => each.toLowerCase())
  for (const each of ['max-age=600', 'httponly', 'secure', 'samesite=strict']) assert.ok(attributes.includes(each), `${each}: ${attributes}`)
  says(await w.telegram(sokha.presses(answer.json.token)), /share your phone number/)
  says(await w.telegram(sokha.shares(PHONE)), /Done/)
  assert.equal((await browser.poll(answer.json.token)).status, 'signed_in')
  assert.deepEqual([...browser.jar.keys()], ['bos_portal'])
}

checks['closing an account: what goes at once, what stays'] = async (w) => {
  const staff = w.staff('sok', { contacts: true })
  const browser = await join(w, person(SOKHA, { first_name: 'Sokha' }))
  const second = w.browser()
  const { token, code } = await second.start()
  const sokha = person(SOKHA, { first_name: 'Sokha' })
  says(await w.telegram(sokha.taps(rightButton(says(await w.telegram(sokha.presses(token)), /as Sokha\?/), code))), /Signed in/)
  assert.deepEqual(await second.poll(), { status: 'signed_in' })
  const gone = [STORED_PHONE, String(SOKHA), 'sokha@example.test', 'NOT-A-REAL-hash', 'saved-list-mark', 'cart-mark']
  w.raw.prepare("UPDATE portal_accounts SET email = 'sokha@example.test', password_hash = 'NOT-A-REAL-hash', wishlist_json = '[\"saved-list-mark\"]', cart_json = '[\"cart-mark\"]'").run()
  const read = () => w.rows('SELECT id, name, member_code, consent_version, consent_at, consent_locale, age_confirmed_at, link_version FROM portal_accounts')[0]
  const { link_version: version, ...before } = read()
  assert.match(before.member_code, /^W-/)

  const answer = await staff.post(`/api/portal-members/${before.id}/actions`, { action: 'close', version, note: 'asked for it' })
  assert.equal(answer.status, 200, answer.text)
  assert.deepEqual(tablesWith(w, gone), [], 'nothing of it stands anywhere in the shop\'s database')
  for (const device of [browser, second]) assert.equal((await device.me()).account, null)
  assert.equal(w.rows('SELECT COUNT(*) AS n FROM portal_sessions WHERE revoked_at IS NULL')[0].n, 0, 'every sign-in is ended, not only refused')
  const after = read()
  delete after.link_version
  assert.deepEqual(after, before,'the name, the membership ID and the record of the agreement stay')
  assert.deepEqual(w.rows('SELECT action, note, user_id FROM portal_member_events'), [{ action: 'close', note: 'asked for it', user_id: staff.id }])
}

checks['a customer stays signed in after weeks without a visit; the limit for unused staff sign-ins does not reach him'] = async (w) => {
  const staff = w.staff('sok', { contacts: true })
  const browser = await join(w, person(SOKHA, { first_name: 'Sokha' }))
  assert.equal((await staff.get('/api/portal-members')).status, 200)
  w.later(100 * 86400)
  await twoDays(w)
  assert.equal((await staff.get('/api/portal-members')).status, 401, 'control: the unused staff sign-in has ended')
  assert.ok((await browser.me()).account)
}

checks['after the move to another database: one sign-in, the same account, nothing else to do'] = async (w) => {
  const sokha = person(SOKHA, { first_name: 'Sokha' })
  const browser = await join(w, sokha)
  assert.equal((await browser.request('/api/portal/account/wishlist', { method: 'PUT', body: { items: [{ id: 7 }] } })).status, 200)
  const { account } = await browser.me()
  const left = /skip: words\(`([^`]+)`/.exec(fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'dbCopyCore.ts'), 'utf8'))[1].split(/\s+/)
  assert.ok(left.includes('portal_sessions') && left.includes('portal_telegram_pending') && !left.includes('portal_accounts'), 'what the move leaves behind')
  for (const table of left.filter((name) => w.rows("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).length)) w.raw.prepare(`DELETE FROM "${table}"`).run()
  assert.equal((await browser.me()).account, null)

  const { token, code } = await browser.start()
  says(await w.telegram(sokha.taps(rightButton(says(await w.telegram(sokha.presses(token)), /as Sokha\?/), code))), /Signed in/)
  assert.deepEqual(await browser.poll(), { status: 'signed_in' })
  assert.deepEqual((await browser.me()).account, account)
  assert.match((await browser.get('/api/portal/account/wishlist')).text, /7/, 'the saved list is there')
  assert.equal(w.rows('SELECT COUNT(*) AS n FROM portal_accounts')[0].n, 1)
}

const faults = [
  ['a customer stays signed in after weeks without a visit; the limit for unused staff sign-ins does not reach him', 'lib/ephemeralRetention.ts', "'portal_sessions', '(revoked_at", "'portal_sessions', '(last_seen_at IS NOT NULL OR revoked_at"],
  ['a sign-in that was not finished is gone within 2 days', 'lib/ephemeralRetention.ts', "'portal_telegram_pending', 'datetime(expires_at) < datetime(@now)'", "'portal_telegram_pending', '@now IS NULL'"],
  ['a sign-in that was not finished is gone within 2 days', 'lib/ephemeralRetention.ts', "'portal_sessions', '(revoked_at", "'portal_sessions', '0 AND (revoked_at"],
  ['the waiting cookie: 10 minutes, no script reads it, gone when signed in', 'routes/portalTelegram.ts', 'maxAge: limits.portalTelegramTokenTtlSeconds', 'maxAge: 86400'],
  ['closing an account: what goes at once, what stays', 'routes/portalMembers.ts', 'email = NULL, cart_json = NULL', 'cart_json = NULL'],
  ['closing an account: what goes at once, what stays', 'routes/portalMembers.ts', "from: \"status <> 'closed'\", signsOut: true", "from: \"status <> 'closed'\", signsOut: false"],
]

async function main() {
  const real = await createSigninWorld()
  let failed = 0
  for (const [name, check] of Object.entries(checks)) {
    try { await real.run(check); console.log(`ok  ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}\n${error.stack}`) }
  }
  if (failed) { process.exitCode = 1; console.error(`${failed} of ${Object.keys(checks).length} failed`); return }

  for (const [name, file, from, to] of faults) {
    const faulty = await createSigninWorld({ [file]: [[from, to]] })
    let caught = null
    try { await faulty.run(checks[name]) } catch (error) { caught = error }
    assert.ok(caught, `a fault stayed green: ${file}: ${from}`)
  }
  console.log(`${Object.keys(checks).length} checks passed; ${faults.length} planted faults were each caught`)
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
