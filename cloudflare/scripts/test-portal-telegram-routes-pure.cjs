'use strict'
// Customers sign in with Telegram: the real Worker from the website's button to the signed-in page, and the attacks on it.
// The last part plants one fault at a time and expects the check of that name to fail.
// Run: node scripts/test-portal-telegram-routes-pure.cjs
const assert = require('node:assert/strict')
const { createSigninWorld, person, SETUP, SHOP_URL, STAFF_URL, WEBHOOK } = require('./harness/telegram-signin-world.cjs')

const SOKHA = 5550001
const PHONE = '+855 12 345 678'
const STORED_PHONE = '012345678'
const START = '/api/portal/auth/telegram/start'
const POLL = '/api/portal/auth/telegram/poll'
const TABLES = ['portal_accounts', 'portal_sessions', 'portal_telegram_pending']

const count = (w, table) => w.rows(`SELECT COUNT(*) AS n FROM ${table}`)[0].n
const counts = (w) => TABLES.map((table) => count(w, table))
const says = (answer, text) => { assert.equal(answer.status, 200, answer.text); assert.match(answer.json.text, text); return answer.json }
const NEVER_EXISTED = 404

const rightButton = (reply, started) => reply.reply_markup.inline_keyboard[0].find((button) => button.text === String(started.code)).callback_data
const wrongButton = (reply, started) => reply.reply_markup.inline_keyboard[0].find((button) => button.text !== String(started.code)).callback_data

async function join(w, who, phone = PHONE) {
  const browser = w.browser()
  const { token } = await browser.start()
  says(await w.telegram(who.presses(token)), /share your phone number/)
  says(await w.telegram(who.shares(phone)), /Done\. Go back/)
  assert.deepEqual(await browser.poll(), { status: 'signed_in' })
  return browser
}

async function askedToConfirm(w, who, browser = w.browser()) {
  const started = await browser.start()
  const question = says(await w.telegram(who.presses(started.token)), /^Sign in to the Example Shop website as Test\?/)
  return { browser, started, question }
}

const checks = {}

// ---------------------------------------------------------------- the way in

checks['a new customer: button, bot, own number, signed in'] = async (w) => {
  const sokha = person(SOKHA)
  const browser = w.browser()
  const start = await w.measure(() => browser.start())
  assert.equal(start.written, 0, 'pressing the button writes nothing')
  const started = start.value
  assert.deepEqual(Object.keys(started).sort(), ['code', 'expiresInSeconds', 'link', 'pollForMs', 'retryAfterMs', 'token'])
  assert.equal(started.link, `https://t.me/example_test_bot?start=${started.token}`)
  assert.ok(started.code >= 10 && started.code <= 99)
  assert.deepEqual(await browser.poll(), { status: 'waiting', retryAfterMs: 2000 })
  assert.deepEqual(await browser.poll(started.token, 99), { status: 'waiting', retryAfterMs: 10000 })

  const share = says(await w.telegram(sokha.presses(started.token)), /share your phone number/)
  assert.equal(share.method, 'sendMessage')
  assert.equal(share.chat_id, SOKHA)
  assert.deepEqual(share.reply_markup.keyboard, [[{ text: 'Share my phone number', request_contact: true }]])
  assert.deepEqual(says(await w.telegram(sokha.shares(PHONE)), /Done/).reply_markup, { remove_keyboard: true })

  assert.deepEqual(await browser.poll(), { status: 'signed_in' })
  assert.equal(browser.jar.has('bos_portal_tg'), false, 'the waiting cookie is gone')
  const { account } = await browser.me()
  assert.equal(account.name, 'Test')
  const [member] = w.rows('SELECT phone, status, contact_id, password_hash, telegram_user_id, consent_version, age_confirmed_at FROM portal_accounts')
  assert.equal(member.phone, STORED_PHONE)
  assert.equal(member.contact_id, null, 'no customer record is touched or linked')
  assert.equal(member.telegram_user_id, SOKHA)
  assert.ok(member.consent_version && member.age_confirmed_at, 'the agreement given on the website is kept')
  assert.deepEqual(counts(w), [1, 1, 0])
  const [session] = w.rows("SELECT julianday(expires_at) - julianday('now') AS days, token_hash FROM portal_sessions")
  assert.ok(session.days > 25, 'the session has the full life of a session, not of a link')
  assert.match(session.token_hash, /^[0-9a-f]{64}$/, 'the link no longer opens anything')
}

checks['a member signs in again: the bot asks, the right number signs in, writes stay small'] = async (w) => {
  const sokha = person(SOKHA)
  await join(w, sokha)
  const { browser, started, question } = await askedToConfirm(w, sokha)
  assert.equal(question.reply_markup.inline_keyboard[0].length, 3)
  const tap = await w.measure(() => w.telegram(sokha.taps(rightButton(question, started))))
  const answer = says(tap.value, /^Signed in\./)
  assert.equal(answer.method, 'answerCallbackQuery')
  assert.equal(answer.show_alert, true)
  assert.equal(tap.written, 1, 'one row: the ticket')
  const claim = await w.measure(() => browser.poll())
  assert.deepEqual(claim.value, { status: 'signed_in' })
  assert.equal(claim.written, 1, 'one row: the ticket becomes the session')
  assert.equal(count(w, 'portal_accounts'), 1)
}

checks['Khmer: the website language decides, and Telegram language where no link is known'] = async (w) => {
  const browser = w.browser()
  const { token } = await browser.start({ locale: 'km' })
  assert.match((await w.telegram(person(SOKHA).presses(token))).json.text, /[\u1780-\u17ff]/)
  assert.match((await w.telegram(person(SOKHA, { language_code: 'km' }).writes('hello'))).json.text, /[\u1780-\u17ff]/)
  says(await w.telegram(person(SOKHA).writes('hello')), /press Continue with Telegram/)
}

checks['the waiting cookie, exactly'] = async (w) => {
  const answer = await w.browser().post(START, { acceptTerms: true, ageConfirmed: true, locale: 'en' })
  assert.equal(answer.cookies.length, 1)
  const [pair, ...attributes] = answer.cookies[0].split('; ')
  assert.match(pair, /^bos_portal_tg=[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{51}$/)
  assert.ok(pair.endsWith(`.${answer.json.token}`))
  assert.deepEqual(attributes.sort(), ['HttpOnly', 'Max-Age=600', `Path=/api/portal/auth/telegram`, 'SameSite=Strict', 'Secure'])
  assert.equal(answer.header('cache-control'), 'private, no-store')
}

checks['start and poll: terms, age and language are needed; only the website itself may ask'] = async (w) => {
  const browser = w.browser()
  for (const body of [{}, { acceptTerms: true, locale: 'en' }, { acceptTerms: true, ageConfirmed: true }, { acceptTerms: 'true', ageConfirmed: true, locale: 'en' }, { acceptTerms: true, ageConfirmed: true, locale: 'fr' }]) {
    const answer = await browser.post(START, body)
    assert.equal(answer.status, 400, JSON.stringify(body))
    assert.equal(answer.json.code, 'portal_telegram_bad_request')
    assert.deepEqual(answer.cookies, [])
  }
  for (const path of [START, POLL]) {
    const bare = await w.send(`${SHOP_URL}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: {} })
    assert.equal(bare.status, 403, path)
    assert.equal(bare.json.code, 'credential_origin_refused')
    const form = await browser.post(path, {}, { headers: { 'content-type': 'text/plain' } })
    assert.equal(form.status, 415, path)
    assert.equal((await browser.post(path, 'x'.repeat(70 * 1024))).status, 413, path)
  }
}

// ---------------------------------------------------------------- the attacks

checks['a forwarded link: only the browser that pressed the button can finish'] = async (w) => {
  const sokha = person(SOKHA)
  await join(w, sokha)
  const { browser, started, question } = await askedToConfirm(w, sokha)
  says(await w.telegram(sokha.taps(rightButton(question, started))), /Signed in/)
  const empty = w.browser()
  assert.deepEqual(await empty.poll(started.token), { status: 'restart' }, 'a browser that never pressed the button')
  const other = w.browser()
  await other.start()
  assert.deepEqual(await other.poll(started.token), { status: 'restart' }, 'a browser with its own waiting cookie')
  for (const thief of [empty, other]) assert.equal(thief.jar.has('bos_portal'), false)
  assert.deepEqual(await browser.poll(), { status: 'signed_in' })
}

checks['a link used twice: one session; the second tap is told so'] = async (w) => {
  const sokha = person(SOKHA)
  await join(w, sokha)
  const { browser, started, question } = await askedToConfirm(w, sokha)
  const button = rightButton(question, started)
  says(await w.telegram(sokha.taps(button)), /Signed in/)
  says(await w.telegram(sokha.taps(button)), /already used/)
  const kept = browser.jar.get('bos_portal_tg')
  const answers = await Promise.all([browser.poll(), browser.poll()])
  assert.deepEqual(answers.map((each) => each.status).sort(), ['signed_in', 'waiting'], 'two polls at once: one session')
  browser.jar.set('bos_portal_tg', kept)
  assert.equal((await browser.poll()).status, 'waiting', 'the same link and cookie again open nothing')
  assert.equal(count(w, 'portal_sessions'), 2, 'the first sign-in and this one')
}

checks['an old link: refused at every step, nothing written'] = async (w) => {
  const sokha = person(SOKHA)
  await join(w, sokha)
  const { browser, started, question } = await askedToConfirm(w, sokha)
  const late = await askedToConfirm(w, sokha)
  w.later(595)
  says(await w.telegram(sokha.taps(rightButton(late.question, late.started))), /Signed in/)
  w.later(10)
  const before = counts(w)
  const old = await w.measure(async () => {
    says(await w.telegram(sokha.presses(started.token)), /no longer valid/)
    says(await w.telegram(person(777001).presses(started.token)), /no longer valid/)
    says(await w.telegram(sokha.taps(rightButton(question, started))), /no longer valid/)
    assert.deepEqual(await browser.poll(), { status: 'restart' })
    assert.deepEqual(await late.browser.poll(), { status: 'restart' }, 'confirmed in time, collected too late')
  })
  assert.equal(old.written, 1, 'one note that an old link was refused, however often it is tried')
  assert.deepEqual(counts(w), before)
}

checks['a foreign call of the webhook: the answer of an address that does not exist, before any database call'] = async (w) => {
  const update = person(SOKHA).writes('hello')
  const cases = {
    'a foreign address': { ip: '203.0.113.9' },
    'no address': { ip: null },
    'a foreign address naming Telegram in other headers': { ip: '203.0.113.9', headers: { 'x-forwarded-for': '149.154.167.220', 'x-real-ip': '149.154.167.220' } },
    'a wrong secret': { secret: 'NOT-A-REAL-webhook-value-of-32-chars-or-mor3' },
    'no secret': { secret: null },
    'the shop host': { host: SHOP_URL },
    'a GET': { method: 'GET' },
    'a PUT': { method: 'PUT' },
  }
  for (const [name, options] of Object.entries(cases)) {
    const { value, calls } = await w.measure(() => w.telegram(update, options))
    assert.equal(value.status, NEVER_EXISTED, name)
    assert.equal(calls.length, 0, `${name}: no database call, on a Worker that just started`)
  }
  assert.equal((await w.telegram(update)).status, 200, 'control: Telegram itself is answered')
}

checks['made-up updates from Telegram: only a private chat with the person themself counts'] = async (w) => {
  const sokha = person(SOKHA)
  await join(w, sokha)
  const { question, started } = await askedToConfirm(w, sokha)
  const group = sokha.presses(started.token)
  group.message.chat = { id: -100, type: 'supergroup' }
  const other = sokha.presses(started.token)
  other.message.chat = { ...other.message.chat, id: 42 }
  const robot = sokha.presses(started.token)
  robot.message.from = { ...robot.message.from, is_bot: true }
  for (const update of [group, other, robot, {}, [], null, { update_id: 1 }, { update_id: 2, edited_message: sokha.writes('x').message }, 'not json']) {
    const { value, written } = await w.measure(() => w.telegram(update))
    assert.equal(value.status, 200)
    assert.equal(value.text, '')
    assert.equal(written, 0)
  }
  const inline = sokha.taps(rightButton(question, started))
  delete inline.callback_query.message
  inline.callback_query.inline_message_id = 'x'
  says(await w.telegram(inline), /no longer valid/)
  const stranger = person(777002)
  await join(w, stranger, '+855 12 999 888')
  const tap = says(await w.telegram(stranger.taps(rightButton(question, started))), /Signed in/)
  assert.equal(tap.show_alert, true)
  const [ticket] = w.rows("SELECT a.telegram_user_id AS id FROM portal_sessions s JOIN portal_accounts a ON a.id = s.account_id WHERE substr(s.token_hash, 1, 4) = 'tg1:'")
  assert.equal(ticket.id, 777002, 'whoever taps signs in as themself, never as the person the question was sent to')
}

checks['a message too large to read: accepted without a word, nothing written, so Telegram does not send it again'] = async (w) => {
  const sokha = person(SOKHA)
  says(await w.telegram(sokha.writes('x'.repeat(60 * 1024))), /press Continue with Telegram/)
  const { value, written } = await w.measure(() => w.telegram(sokha.writes('x'.repeat(70 * 1024))))
  assert.deepEqual([value.status, value.text, written], [200, '', 0])
  assert.equal((await w.telegram(sokha.writes('x'.repeat(70 * 1024)), { secret: null })).status, NEVER_EXISTED, 'a stranger learns nothing from it')
}

checks['the wrong number: nothing is opened'] = async (w) => {
  const sokha = person(SOKHA)
  await join(w, sokha)
  const { browser, started, question } = await askedToConfirm(w, sokha)
  const tap = await w.measure(() => w.telegram(sokha.taps(wrongButton(question, started))))
  says(tap.value, /not the one on the website/)
  assert.equal(tap.written, 0)
  assert.equal((await browser.poll()).status, 'waiting')
}

checks['phone numbers: only the own number counts, a held number is refused, a new number keeps the account'] = async (w) => {
  const sokha = person(SOKHA)
  const owner = await join(w, sokha)
  const thief = person(666001)
  const browser = w.browser()
  const { token } = await browser.start()
  says(await w.telegram(thief.presses(token)), /share your phone number/)
  const before = counts(w)
  says(await w.telegram(thief.shares(PHONE, SOKHA)), /Only your own number/)
  says(await w.telegram(thief.shares(PHONE, null)), /Only your own number/)
  says(await w.telegram(thief.shares('+888 0123 4567')), /with a phone number/)
  assert.deepEqual(counts(w), before)
  says(await w.telegram(thief.shares(PHONE)), /already has an account\. Contact the shop/)
  assert.equal((await browser.poll()).status, 'waiting')
  assert.equal(count(w, 'portal_accounts'), 1, 'the number stays with its owner')

  // Sokha changed the number inside Telegram: the account there is the same, and Telegram names no number when the customer taps.
  const saved = { items: [{ id: 7 }] }
  assert.equal((await owner.request('/api/portal/account/wishlist', { method: 'PUT', body: saved })).status, 200)
  const { browser: again, started, question } = await askedToConfirm(w, sokha)
  says(await w.telegram(sokha.taps(rightButton(question, started))), /Signed in/)
  assert.deepEqual(await again.poll(), { status: 'signed_in' })
  assert.deepEqual((await again.me()).account, (await owner.me()).account, 'the same account, and the first device is still signed in')
  assert.deepEqual((await again.get('/api/portal/account/wishlist')).json, (await owner.get('/api/portal/account/wishlist')).json)
  assert.match((await again.get('/api/portal/account/wishlist')).text, /7/, 'the saved list is there')
  assert.deepEqual(w.rows('SELECT phone FROM portal_accounts'), [{ phone: STORED_PHONE }], 'a sign-in goes by the Telegram account; the shop keeps the number it knows')
}

checks['one number proved twice in the same moment: the first joins, the second is told why not'] = async (w) => {
  for (const [second, text] of [[person(666004), /already has an account\. Contact the shop/], [null, /You already have an account/]]) {
    const first = person(second ? SOKHA : SOKHA + 1), other = second ?? first, phone = second ? PHONE : '+855 12 999 888'
    const [one, two] = [w.browser(), w.browser()]
    says(await w.telegram(other.presses((await two.start()).token)), /share your phone number/)
    says(await w.telegram(first.presses((await one.start()).token)), /share your phone number/)
    let won = null
    w.beforeNext = ['INSERT INTO portal_accounts', async () => { won = await w.telegram(first.shares(phone)) }]
    const late = await w.telegram(other.shares(phone))
    says(won, /Done/)
    says(late, text)
    assert.deepEqual([await one.poll(), (await two.poll()).status], [{ status: 'signed_in' }, 'waiting'])
  }
  assert.equal(count(w, 'portal_accounts'), 2)
}

checks['a forwarded contact card proves no number, not even the own card: it can be from before the number had a new owner'] = async (w) => {
  const former = person(666003)
  const { token } = await w.browser().start()
  says(await w.telegram(former.presses(token)), /share your phone number/)
  const before = counts(w)
  const marks = { forward_origin: { type: 'user', date: 1600000000, sender_user: { id: 666003 } }, forward_date: 1600000000, forward_from: { id: 666003 } }
  for (const fields of [marks, ...Object.entries(marks).map(([key, value]) => ({ [key]: value }))]) {
    const card = former.shares(PHONE)
    Object.assign(card.message, fields)
    const { value, written } = await w.measure(() => w.telegram(card))
    says(value, /Use the Share my phone number button/)
    assert.equal(written, fields === marks ? 1 : 0, `${Object.keys(fields).join()}: nothing but the one note of the first refusal`)
  }
  assert.deepEqual(counts(w), before)
  says(await w.telegram(former.shares(PHONE)), /Done/)
}

checks['thousands of starts: no row; five tries for a person; thirty new members an hour'] = async (w) => {
  const { written, calls } = await w.measure(async () => { for (let i = 0; i < 300; i += 1) await w.browser().start() })
  assert.equal(written, 0)
  assert.ok(calls.filter((call) => call.some((sql) => sql.includes('telegram'))).length <= 1, 'one read of the switch for all of them')
  const pest = person(666002)
  const { token } = await w.browser().start()
  for (let i = 0; i < 5; i += 1) says(await w.telegram(pest.presses(token)), /share your phone number/)
  const sixth = await w.measure(() => w.telegram(pest.presses(token)))
  says(sixth.value, /Too many tries/)
  assert.equal(sixth.written, 1, 'the one note of the refusal')
  assert.equal((await w.measure(() => w.telegram(pest.presses(token)))).written, 0, 'no second note however often')
  assert.equal(count(w, 'portal_telegram_pending'), 1, 'one row for one person, however often')
  for (let i = 0; i < 30; i += 1) await join(w, person(888000 + i), `+855 12 100 ${String(100 + i)}`)
  const late = person(889000)
  const { token: last } = await w.browser().start()
  says(await w.telegram(late.presses(last)), /share your phone number/)
  says(await w.telegram(late.shares('+855 12 100 999')), /Too many new accounts/)
  assert.equal(count(w, 'portal_accounts'), 30)
}

checks['a flood from one network is refused on its own; another network and the password sign-in go on'] = async (w) => {
  const used = new Map()
  w.env.SIGN_IN_LIMITER = { limit: async ({ key }) => { used.set(key, (used.get(key) ?? 0) + 1); return { success: used.get(key) <= 120 } } }
  const browser = w.browser()
  for (let i = 0; i < 60; i += 1) { await browser.start(); assert.equal((await browser.poll()).status, 'waiting') }
  const flood = await w.measure(() => browser.post(START, { acceptTerms: true, ageConfirmed: true, locale: 'en' }))
  assert.equal(flood.value.status, 429)
  assert.equal(flood.value.header('retry-after'), '60')
  assert.equal(flood.value.json.code, 'rate_limited')
  assert.equal((await browser.post(POLL, { token: 'x' })).status, 429)
  assert.equal((await browser.post(START, { acceptTerms: true, ageConfirmed: true, locale: 'en' }, { headers: { 'cf-connecting-ip': '198.51.100.9' } })).status, 200)
  assert.deepEqual([...used.keys()], ['shop.example.test|telegram-sign-in|203.0.113.7', 'shop.example.test|telegram-sign-in|198.51.100.9'])
  w.env.SIGN_IN_LIMITER = { limit: async () => { throw new Error('down') } }
  await browser.start()
  assert.equal((await browser.poll()).status, 'waiting', 'a limiter that is down admits')
}

checks['a member blocked by the shop: refused at the question, at the tap, at the last step and on every page after'] = async (w) => {
  const sokha = person(SOKHA)
  const signedIn = await join(w, sokha)
  const block = (status) => w.raw.prepare('UPDATE portal_accounts SET status = ?').run(status)
  const { browser, started, question } = await askedToConfirm(w, sokha)
  const second = await askedToConfirm(w, sokha)
  says(await w.telegram(sokha.taps(rightButton(question, started))), /Signed in/)
  block('suspended')
  assert.equal((await signedIn.me()).account, null)
  assert.equal((await browser.poll()).status, 'waiting', 'confirmed before the block, collected after it')
  assert.equal(browser.jar.has('bos_portal'), false)
  says(await w.telegram(sokha.taps(rightButton(second.question, second.started))), /paused\. Contact the shop/)
  says(await w.telegram(sokha.presses((await w.browser().start()).token)), /paused\. Contact the shop/)
  block('active')
  assert.deepEqual(await browser.poll(), { status: 'signed_in' }, 'control: the same browser once the shop lifts it')
}

checks['sign out everywhere else: other devices and unused links end, this one stays'] = async (w) => {
  const sokha = person(SOKHA)
  const phone = await join(w, sokha)
  const signIn = async () => { const at = await askedToConfirm(w, sokha); says(await w.telegram(sokha.taps(rightButton(at.question, at.started))), /Signed in/); return at.browser }
  const laptop = await signIn()
  assert.deepEqual(await laptop.poll(), { status: 'signed_in' })
  const waiting = await signIn()
  const devices = await phone.get('/api/portal/account/devices')
  assert.deepEqual(devices.json, { count: 2 }, 'a link that was never collected is not a device')
  assert.equal(devices.header('cache-control'), 'private, no-store', 'one customer\'s answer is stored nowhere')
  assert.deepEqual((await phone.post('/api/portal/account/devices/sign-out-others')).json, { revoked: 2 })
  assert.ok((await phone.me()).account)
  assert.equal((await laptop.me()).account, null)
  assert.equal((await waiting.poll()).status, 'waiting')
  assert.equal(waiting.jar.has('bos_portal'), false)
  assert.deepEqual((await phone.get('/api/portal/account/devices')).json, { count: 1 })
  const stranger = w.browser()
  assert.equal((await stranger.get('/api/portal/account/devices')).status, 401)
  assert.equal((await stranger.post('/api/portal/account/devices/sign-out-others')).status, 401)
}

checks['a short sign-in of last week is counted, still opens the account, and can be ended'] = async (w) => {
  const sokha = person(SOKHA)
  const borrowed = await join(w, sokha) // a computer in a shop, used for one minute and forgotten
  w.later(60)
  assert.ok((await borrowed.me()).account)
  w.later(7 * 86400)
  const { browser: phone, started, question } = await askedToConfirm(w, sokha)
  says(await w.telegram(sokha.taps(rightButton(question, started))), /Signed in/)
  assert.deepEqual(await phone.poll(), { status: 'signed_in' })
  assert.deepEqual((await phone.get('/api/portal/account/devices')).json, { count: 2 })
  assert.deepEqual((await phone.post('/api/portal/account/devices/sign-out-others')).json, { revoked: 1 })
  assert.equal((await borrowed.me()).account, null)
  assert.deepEqual((await phone.get('/api/portal/account/devices')).json, { count: 1 })
}

checks['one browser, two people: the last one signed in wins, and waiting signs nobody out'] = async (w) => {
  const browser = await join(w, person(SOKHA))
  const first = (await browser.me()).account
  await browser.start()
  assert.equal((await browser.poll()).status, 'waiting')
  assert.deepEqual((await browser.me()).account, first, 'still signed in while waiting')
  const dara = person(5550002, { first_name: 'Dara' })
  says(await w.telegram(dara.presses(browser.started.token)), /share your phone number/)
  says(await w.telegram(dara.shares('+855 12 777 666')), /Done/)
  const held = { ...browser.jar.get('bos_portal') }
  assert.deepEqual(await browser.poll(), { status: 'signed_in' })
  assert.equal((await browser.me()).account.name, 'Dara')
  browser.jar.set('bos_portal', held)
  assert.equal((await browser.me()).account, null, 'the session of the first person has ended')
}

checks['two tabs: the older one does not spoil the newer one'] = async (w) => {
  const sokha = person(SOKHA)
  await join(w, sokha)
  const browser = w.browser()
  const older = await browser.start({ locale: 'km' })
  const { started, question } = await askedToConfirm(w, sokha, browser)
  assert.deepEqual(await browser.poll(older.token), { status: 'restart' })
  says(await w.telegram(sokha.taps(rightButton(question, started))), /Signed in/)
  assert.deepEqual(await browser.poll(started.token), { status: 'signed_in' })
  assert.deepEqual(await browser.poll(older.token), { status: 'signed_in' }, 'the older tab learns that this browser is signed in')
}

checks['the page was dropped while Telegram was open: the button goes on with the same sign-in'] = async (w) => {
  const sokha = person(SOKHA)
  await join(w, sokha)
  const { browser, started, question } = await askedToConfirm(w, sokha)
  says(await w.telegram(sokha.taps(rightButton(question, started))), /Signed in/)
  const again = await browser.start()
  assert.deepEqual([again.token, again.link, again.code, again.retryAfterMs], [started.token, started.link, started.code, 0], 'the same number, asked at once')
  assert.deepEqual(await browser.poll(), { status: 'signed_in' }, 'the tap made before the page was dropped counts')
  assert.equal(count(w, 'portal_sessions'), 2, 'the first sign-in and this one')
  assert.notEqual((await browser.start()).token, started.token, 'a finished sign-in is not taken up again')

  const dara = person(5550002, { first_name: 'Dara' })
  const phone = w.browser()
  says(await w.telegram(dara.presses((await phone.start()).token)), /share your phone number/)
  await phone.start()
  says(await w.telegram(dara.shares('+855 12 777 666')), /Done/)
  await phone.start()
  assert.deepEqual(await phone.poll(), { status: 'signed_in' }, 'a new customer too')
}

checks['another number: after Cancel, in another language, in the last two minutes, and never for another browser'] = async (w) => {
  const browser = w.browser()
  const first = await browser.start()
  const cancelled = await browser.start({ fresh: true })
  assert.notEqual(cancelled.token, first.token)
  const khmer = await browser.start({ locale: 'km' })
  assert.notEqual(khmer.token, cancelled.token)
  w.later(470)
  const inTime = await browser.start({ locale: 'km' })
  assert.equal(inTime.token, khmer.token)
  assert.ok(inTime.expiresInSeconds <= 130, String(inTime.expiresInSeconds))
  w.later(20)
  assert.notEqual((await browser.start({ locale: 'km' })).token, khmer.token)

  const other = w.browser()
  const theirs = await other.start()
  const [secret] = browser.jar.get('bos_portal_tg').value.split('.')
  browser.jar.set('bos_portal_tg', { value: `${secret}.${theirs.token}`, path: '/api/portal/auth/telegram' })
  assert.notEqual((await browser.start()).token, theirs.token, 'a link of another browser is not taken up')
}

checks['a link is not a session: nothing in it or made from it opens the account'] = async (w) => {
  const sokha = person(SOKHA)
  await join(w, sokha)
  const { browser, started, question } = await askedToConfirm(w, sokha)
  says(await w.telegram(sokha.taps(rightButton(question, started))), /Signed in/)
  const [{ token_hash: ticket }] = w.rows("SELECT token_hash FROM portal_sessions WHERE substr(token_hash, 1, 4) = 'tg1:'")
  for (const value of [started.token, ticket, ticket.slice(4), browser.jar.get('bos_portal_tg').value]) {
    const thief = w.browser()
    thief.jar.set('bos_portal', { value, path: '/' })
    assert.equal((await thief.me()).account, null)
    assert.equal((await thief.get('/api/portal/account/cart')).status, 401)
  }
}

checks['the database fails half way: no half sign-in, and the next try works'] = async (w) => {
  const sokha = person(SOKHA)
  await join(w, sokha)
  const { browser, started, question } = await askedToConfirm(w, sokha)
  w.failNext = 'INSERT INTO portal_sessions'
  const later = says(await w.telegram(sokha.taps(rightButton(question, started))), /Something went wrong/)
  assert.equal(later.method, 'answerCallbackQuery')
  says(await w.telegram(sokha.taps(rightButton(question, started))), /Signed in/)
  w.failNext = 'SET token_hash = ?'
  const failed = await browser.post(POLL, { token: started.token, attempt: 0 })
  assert.ok(failed.status >= 500, String(failed.status))
  assert.equal(browser.jar.has('bos_portal'), false)
  assert.deepEqual(await browser.poll(), { status: 'signed_in' })
}

checks['no log line holds a person, a link or a secret'] = async (w) => {
  const sokha = person(SOKHA, { first_name: 'Sokhalongname' })
  const browser = w.browser()
  const { token } = await browser.start()
  const secrets = [token, browser.jar.get('bos_portal_tg').value, String(SOKHA), '345 678', STORED_PHONE, 'Sokhalongname', ...Object.values(SETUP).slice(0, 3)]
  await w.telegram(sokha.presses(token))
  w.failNext = 'FROM portal_telegram_pending'
  await w.telegram(sokha.shares(PHONE))
  await w.telegram('{"update_id":1,"message":{"contact":{"phone_number":"+855 12 345 678"')
  await w.telegram(sokha.shares(PHONE))
  await browser.poll()
  assert.ok(w.logs.some((line) => line.includes('[portal-telegram]')), 'control: the failure was logged')
  for (const secret of secrets) assert.equal(w.logs.filter((line) => line.includes(secret)).length, 0, 'a private value is in the log')
}

// ---------------------------------------------------------------- planted faults

const faults = [
  ['a forwarded link: only the browser that pressed the button can finish', 'routes/portalTelegram.ts', 'browserSecret && (await cookieMatchesBinding(verified, browserSecret))', 'browserSecret'],
  ['another number: after Cancel, in another language, in the last two minutes, and never for another browser', 'routes/portalTelegram.ts', ' || !(await cookieMatchesBinding(verified, browserSecret))', ''],
  ['another number: after Cancel, in another language, in the last two minutes, and never for another browser', 'routes/portalTelegram.ts', 'expiresInSeconds > RESUME_SECONDS_LEFT ?', 'expiresInSeconds > 0 ?'],
  ['the page was dropped while Telegram was open: the button goes on with the same sign-in', 'routes/portalTelegram.ts', 'if (waiting) return answer(waiting, 0)', ''],
  ['a foreign call of the webhook: the answer of an address that does not exist, before any database call', 'routes/portalTelegram.ts', 'if (!verdict.ok) return c.notFound()', ''],
  ['a foreign call of the webhook: the answer of an address that does not exist, before any database call', 'routes/portalTelegram.ts', 'if (!isStaffHostname(new URL(c.req.url).hostname)) return c.notFound()', ''],
  ['a foreign call of the webhook: the answer of an address that does not exist, before any database call', 'lib/portalTelegramToken.ts', "headers.get('CF-Connecting-IP')", "headers.get('X-Forwarded-For')"],
  ['an old link: refused at every step, nothing written', 'routes/portalTelegram.ts', "  AND revoked_at IS NULL\n  AND datetime(expires_at) > datetime(@now)\n  AND EXISTS (SELECT 1 FROM portal_accounts", '  AND revoked_at IS NULL\n  AND EXISTS (SELECT 1 FROM portal_accounts', [['lib/portalTelegramToken.ts', 'nowSeconds < expiry &&', '']]],
  ['a member blocked by the shop: refused at the question, at the tap, at the last step and on every page after', 'routes/portalTelegram.ts', "WHERE a.id = portal_sessions.account_id AND a.status = 'active'", 'WHERE a.id = portal_sessions.account_id'],
  ['one browser, two people: the last one signed in wins, and waiting signs nobody out', 'routes/portalTelegram.ts', '\n  AND EXISTS (SELECT 1 FROM portal_sessions WHERE token_hash = @session_hash)', ''],
  ['one browser, two people: the last one signed in wins, and waiting signs nobody out', 'routes/portalTelegram.ts', '...(held ? [{ sql: S_C2, params }] : [])', ''],
  ['two tabs: the older one does not spoil the newer one', 'routes/portalTelegram.ts', "  const state = await getPortalAccountState(c)\n  return c.json({ status: state.status", "  deleteCookie(c, START_COOKIE, { path: START_COOKIE_PATH, secure: true })\n  const state = await getPortalAccountState(c)\n  return c.json({ status: state.status"],
  ['sign out everywhere else: other devices and unused links end, this one stays', 'lib/portalSession.ts', 'AND revoked_at IS NULL AND token_hash <> @token_hash', 'AND revoked_at IS NULL'],
  ['a short sign-in of last week is counted, still opens the account, and can be ended', 'lib/portalSession.ts', "AND datetime(expires_at) > datetime(@now)\n  `).get<{ n: number }>", "AND datetime(expires_at) > datetime(@now) AND (datetime(last_seen_at) > datetime(created_at, '+60 seconds') OR datetime(created_at) > datetime(@now, '-86400 seconds'))\n  `).get<{ n: number }>"],
  ['the waiting cookie, exactly', 'routes/portalTelegram.ts', "sameSite: 'Strict'", "sameSite: 'Lax'"],
  ['the database fails half way: no half sign-in, and the next try works', 'routes/portalTelegram.ts', "    return c.json(botMethod(update, { id: 'R-LATER', lang: languageOf(update) }))", '    throw error'],
  ['no log line holds a person, a link or a secret', 'routes/portalTelegram.ts', "error instanceof Error ? error.message : 'unknown')", 'JSON.stringify(update))'],
  ['phone numbers: only the own number counts, a held number is refused, a new number keeps the account', 'lib/portalTelegramToken.ts', '|| userId !== fromId', ''],
  ['a forwarded contact card proves no number, not even the own card: it can be from before the number had a new owner', 'lib/portalTelegramToken.ts', 'message.forward_origin !== undefined || ', ''],
  ['a forwarded contact card proves no number, not even the own card: it can be from before the number had a new owner', 'lib/portalTelegramToken.ts', ' || message.forward_from !== undefined', ''],
  ['a message too large to read: accepted without a word, nothing written, so Telegram does not send it again','routes/portalTelegram.ts', 'refused.status === 413 ? c.body(null, 200) : refused', 'refused'],
  ['one number proved twice in the same moment: the first joins, the second is told why not', 'lib/portalTelegramJoin.ts', "taken.telegram_user_id === tg ? 'R-DONE-ALREADY' : 'R-PHONE-HELD'", "'R-PHONE-HELD'"],
]

async function main() {
  const real = await createSigninWorld()
  let failed = 0
  for (const [name, check] of Object.entries(checks)) {
    try { await real.run(check); console.log(`ok  ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}\n${error.stack}`) }
  }
  if (failed) { process.exitCode = 1; console.error(`${failed} of ${Object.keys(checks).length} failed`); return }

  for (const [name, file, from, to, more = []] of faults) {
    const edits = { [file]: [[from, to]] }
    for (const [otherFile, otherFrom, otherTo] of more) (edits[otherFile] ??= []).push([otherFrom, otherTo])
    const faulty = await createSigninWorld(edits)
    let caught = null
    try { await faulty.run(checks[name]) } catch (error) { caught = error }
    assert.ok(caught, `a fault stayed green: ${file}: ${from}`)
  }
  console.log(`${Object.keys(checks).length} checks passed; ${faults.length} planted faults were each caught`)
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
