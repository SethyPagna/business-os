'use strict'
// A phone number counts only when Telegram marks it as the answer to the bot's own button, and the sign-in goes on only after one real try
// has shown that the button is marked and an old card is not. The real Worker; the test plays Telegram and the administrator.
// Run: node scripts/test-portal-telegram-try-pure.cjs [--root <another checkout's cloudflare folder>]
const assert = require('node:assert/strict')
const { createSigninWorld, person, SETUP, SWITCH, BOT_KEY, BOT, STAFF_URL, WEBHOOK } = require('./harness/telegram-signin-world.cjs')

const rootAt = process.argv.indexOf('--root')
const SOURCE_ROOT = rootAt > 0 ? process.argv[rootAt + 1] : undefined
const TRIED = 'customer_portal_telegram_tried_at'
const TRY = 'customer_portal_telegram_try'
const CONNECTED_AT = 'customer_portal_telegram_connected_at'
const ADMIN = 5550009
const PHONE = '+855 12 345 678'
const DIGITS = /12\D?345\D?678/

const telegramApi = (username = 'example_test_bot') => async (address) => {
  const method = address.split('/').pop()
  if (method === 'getMe') return { ok: true, result: { username } }
  if (method === 'getWebhookInfo') return { ok: true, result: { url: `${STAFF_URL}${WEBHOOK}` } }
  return { ok: true, result: true }
}
const OFF = { switchValue: null, settings: { [CONNECTED_AT]: '2026-12-19T00:00:00.000Z' }, telegramApi: telegramApi() }

const setting = (w, key) => w.rows('SELECT value FROM settings WHERE key = ?', key)[0]?.value ?? null
const accounts = (w) => w.rows('SELECT COUNT(*) AS n FROM portal_accounts')[0].n
const reply = async (w, update) => (await w.telegram(update)).json
const marked = (who) => who.shares(PHONE)
const unmarked = (who) => who.shares(PHONE, who.id, null)
const named = (who) => { const update = who.shares(PHONE, who.id, null); update.message.forward_origin = { type: 'user', sender_user: { id: who.id }, date: 1 }; return update }

// The administrator presses Try in the panel, then Start in Telegram on their own phone.
async function startTry(w, who = person(ADMIN)) {
  const admin = w.staff(`owner${who.id}${w.calls.length}`, { all: true })
  const answer = await admin.post('/api/portal-telegram/try', {})
  assert.equal(answer.status, 200, answer.text)
  const token = /\?start=([A-Za-z0-9_-]{51})$/.exec(answer.json.link)[1]
  return { admin, who, token, state: async () => (await admin.get('/api/portal-telegram/try')).json }
}

const checks = {}
const options = {}
const check = (name, fn, extra = OFF) => { checks[name] = fn; options[name] = extra }

check('a card with no mark of our bot joins nobody: typed, forwarded with the name hidden, or answering another bot', async (w) => {
  const sokha = person(5550001)
  const browser = w.browser()
  const { token } = await browser.start()
  await w.telegram(sokha.presses(token))
  const foreign = sokha.shares(PHONE, sokha.id, { message_id: 3, date: 1, chat: { id: sokha.id, type: 'private' }, from: { id: 999999, is_bot: true, first_name: 'Other' } })
  for (const [name, update] of [['no mark', unmarked(sokha)], ['another bot', foreign], ['forwarded', named(sokha)]]) {
    assert.match((await reply(w, update)).text, /Share my phone number button/, name)
    assert.equal(accounts(w), 0, name)
  }
  assert.match((await reply(w, marked(sokha))).text, /Done/, 'control: the button itself')
  assert.equal(accounts(w), 1)
}, { switchValue: 'true' })

check('a customer who is already connected signs in by tapping the number, with no card', async (w) => {
  const sokha = person(5550001)
  const first = w.browser()
  const { token } = await first.start()
  await w.telegram(sokha.presses(token))
  await w.telegram(marked(sokha))
  const browser = w.browser()
  const started = await browser.start()
  const question = await reply(w, sokha.presses(started.token))
  const button = question.reply_markup.inline_keyboard[0].find((each) => each.text === String(started.code)).callback_data
  assert.match((await reply(w, sokha.taps(button))).text, /^Signed in/)
  assert.deepEqual(await browser.poll(), { status: 'signed_in' })
}, { switchValue: 'true' })

check('the whole try: button, forwarded card, and the sign-in is on by itself', async (w) => {
  const run = await startTry(w)
  assert.deepEqual(await run.state(), { tried: false, switch: null, step: 'start' })
  const share = await reply(w, run.who.presses(run.token))
  assert.equal(share.reply_markup.keyboard[0][0].request_contact, true)
  const forward = await reply(w, marked(run.who))
  assert.match(forward.text, /Hide sender/)
  assert.deepEqual(forward.reply_markup, { remove_keyboard: true }, 'the button cannot be pressed a second time')
  assert.match((await reply(w, named(run.who))).text, /not hidden/)
  assert.equal(setting(w, SWITCH), null, 'not yet')
  assert.equal((await reply(w, unmarked(run.who))).text, 'Sign-in with Telegram is on.')
  assert.equal(setting(w, SWITCH), 'true')
  assert.ok(Date.parse(setting(w, TRIED)))
  assert.deepEqual(await run.state(), { tried: true, switch: 'true', step: 'done' })
  assert.equal(accounts(w), 0, 'the try makes no account')
  assert.equal((await w.browser().get('/api/portal/config')).json.telegramSignin, true, 'on at once, not after the memo')
  for (const [name, text] of [['settings', JSON.stringify(w.rows('SELECT * FROM settings'))], ['audit', JSON.stringify(w.rows('SELECT * FROM audit_logs'))], ['log', w.logs.join('\n')]]) {
    assert.doesNotMatch(text, DIGITS, `no phone number in ${name}`)
    assert.equal(text.includes(run.token), false, `no try token in ${name}`)
  }
})

check('Telegram sends no mark: said so, the sign-in stays off', async (w) => {
  const run = await startTry(w)
  await w.telegram(run.who.presses(run.token))
  assert.equal((await reply(w, unmarked(run.who))).text, 'Telegram sent no mark. Sign-in stays off.')
  assert.deepEqual(await run.state(), { tried: false, switch: null, step: 'no-mark' })
  assert.equal((await reply(w, unmarked(run.who))).text, 'Telegram sign-in is not available right now.', 'the try is over')
  assert.equal(setting(w, SWITCH), null)
})

check('the forwarded card carries the mark too: said so, the sign-in stays off', async (w) => {
  const run = await startTry(w)
  await w.telegram(run.who.presses(run.token))
  await w.telegram(marked(run.who))
  assert.equal((await reply(w, marked(run.who))).text, 'An old card looks like a new one. Sign-in stays off.')
  assert.deepEqual(await run.state(), { tried: false, switch: null, step: 'card-passes' })
  assert.equal(setting(w, SWITCH), null)
})

check('switched off by hand stays off: the try proves, it does not turn on', async (w) => {
  const run = await startTry(w)
  await w.telegram(run.who.presses(run.token))
  await w.telegram(marked(run.who))
  assert.match((await reply(w, unmarked(run.who))).text, /turn it on in the website editor/)
  assert.equal(setting(w, SWITCH), 'false')
  assert.deepEqual(await run.state(), { tried: true, switch: 'false', step: 'done' })
  assert.equal((await run.admin.post('/api/settings', { [SWITCH]: 'true' })).status, 200, 'and the administrator can now turn it on')
}, { ...OFF, switchValue: 'false' })

check('a stranger, a late answer and another link change nothing', async (w) => {
  const run = await startTry(w)
  const stranger = person(666001)
  const other = `${run.token.slice(0, 50)}${run.token.endsWith('A') ? 'B' : 'A'}`
  assert.equal((await reply(w, run.who.presses(other))).text, 'Telegram sign-in is not available right now.')
  await w.telegram(run.who.presses(run.token))
  assert.equal((await reply(w, stranger.presses(run.token))).text, 'Telegram sign-in is not available right now.')
  for (const update of [marked(stranger), unmarked(stranger)]) assert.equal((await reply(w, update)).text, 'Telegram sign-in is not available right now.')
  assert.match((await reply(w, run.who.shares(PHONE, stranger.id))).text, /Share my phone number button/, "somebody else's card")
  w.later(901)
  assert.equal((await reply(w, marked(run.who))).text, 'Telegram sign-in is not available right now.')
  assert.deepEqual([setting(w, SWITCH), setting(w, TRIED), accounts(w)], [null, null, 0])
})

check('only an administrator starts a try, and only with a connected bot while the sign-in is off', async (w) => {
  const sok = w.staff('sok', { settings: true, customer_portal: true })
  assert.equal((await sok.post('/api/portal-telegram/try', {})).status, 404)
  assert.equal((await sok.get('/api/portal-telegram/try')).status, 404)
  const admin = w.staff('owner', { all: true })
  w.raw.prepare('DELETE FROM settings WHERE key = ?').run(BOT_KEY)
  assert.equal((await admin.post('/api/portal-telegram/try', {})).json.code, 'telegram_not_connected')
  w.raw.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(BOT_KEY, BOT)
  w.raw.prepare("INSERT INTO settings (key, value) VALUES (?, 'true')").run(SWITCH)
  assert.equal((await admin.post('/api/portal-telegram/try', {})).json.code, 'telegram_already_on')
  assert.equal(setting(w, TRY), null)
})

check('the Worker asks for the proof: no try or no connected bot, no switching on; off is always possible', async (w) => {
  const admin = w.staff('owner', { all: true })
  const on = () => admin.post('/api/settings', { [SWITCH]: 'true' })
  const refused = await on()
  assert.deepEqual([refused.status, refused.json.code], [409, 'telegram_try_required'])
  assert.equal(setting(w, SWITCH), null)
  for (const key of [TRIED, TRY]) {
    const forged = await admin.post('/api/settings', { [key]: '2026-12-31T00:00:00.000Z' })
    assert.equal(forged.status, 403, `the proof cannot be typed in: ${key}`)
    assert.equal(setting(w, key), null)
  }
  w.raw.prepare("INSERT INTO settings (key, value) VALUES (?, '2026-12-31T00:00:00.000Z')").run(TRIED)
  w.raw.prepare('UPDATE settings SET value = ? WHERE key = ?').run('654321:other_bot', BOT_KEY)
  assert.equal((await on()).json.code, 'telegram_try_required', 'the stored name is of a bot that is not the one in the token')
  w.raw.prepare('UPDATE settings SET value = ? WHERE key = ?').run(BOT, BOT_KEY)
  assert.equal((await on()).status, 200)
  assert.equal((await admin.post('/api/settings', { [SWITCH]: 'false' })).status, 200)
  assert.equal(setting(w, SWITCH), 'false')
  const seen = (await admin.get('/api/settings')).text
  assert.equal(seen.includes(TRIED), false, 'the settings screen never loads it, so its Save never sends it back')
})

check('before a number is shared the bot says which browser it signs in, and whose button it must have been', async (w) => {
  for (const [locale, says] of [
    ['en', /^This signs in the browser that opened this link\. .*pressed Continue with Telegram on the Example Shop website a moment ago/],
    ['km', /«បន្តជាមួយ Telegram» នៅលើគេហទំព័រ Example Shop/],
  ]) {
    const who = person(locale === 'en' ? 5550001 : 5550002)
    const browser = w.browser()
    const { token } = await browser.start({ locale })
    const asked = await reply(w, who.presses(token))
    assert.match(asked.text, says)
    assert.ok([...asked.text].length <= 200, String([...asked.text].length))
    assert.equal(asked.reply_markup.keyboard[0][0].request_contact, true, 'no extra step')
  }
}, { switchValue: 'true' })

check('another bot puts the sign-in off until it is tried again; the same bot keeps it on', async (w) => {
  const admin = w.staff('owner', { all: true })
  const connect = async () => assert.equal((await admin.post('/api/portal-telegram/connect', {})).json.state, 'connected')
  const otherBot = () => w.raw.prepare('UPDATE settings SET value = ? WHERE key = ?').run('654321:other_bot', BOT_KEY)
  w.raw.prepare("INSERT INTO settings (key, value) VALUES (?, '2026-12-31T00:00:00.000Z')").run(TRIED)
  await connect()
  assert.deepEqual([setting(w, SWITCH), Boolean(setting(w, TRIED))], ['true', true], 'the same bot')
  otherBot()
  await connect()
  assert.deepEqual([setting(w, SWITCH), setting(w, TRIED)], ['try_again', null])
  assert.equal('telegramSignin' in (await w.browser().get('/api/portal/config')).json, false)
  const run = await startTry(w)
  await w.telegram(run.who.presses(run.token))
  await w.telegram(marked(run.who))
  otherBot()
  await connect()
  assert.equal(setting(w, TRY), null, 'a running try of the old bot ends with it')
  const again = await startTry(w)
  await w.telegram(again.who.presses(again.token))
  await w.telegram(marked(again.who))
  assert.equal((await reply(w, unmarked(again.who))).text, 'Sign-in with Telegram is on.')
  assert.equal(setting(w, SWITCH), 'true')
}, { ...OFF, switchValue: 'true' })

check('another bot leaves a switch turned off by hand as it is', async (w) => {
  w.raw.prepare('UPDATE settings SET value = ? WHERE key = ?').run('654321:other_bot', BOT_KEY)
  assert.equal((await w.staff('owner', { all: true }).post('/api/portal-telegram/connect', {})).json.state, 'connected')
  assert.equal(setting(w, SWITCH), 'false')
}, { ...OFF, switchValue: 'false' })

check('the first card delivered twice does not fail the try', async (w) => {
  const run = await startTry(w)
  await w.telegram(run.who.presses(run.token))
  const card = marked(run.who)
  await w.telegram(card)
  assert.match((await reply(w, card)).text, /Hide sender/)
  assert.equal((await run.state()).step, 'forward')
  assert.equal((await reply(w, unmarked(run.who))).text, 'Sign-in with Telegram is on.')
})

check('the try takes no forwarded card as the button, and no other person\'s card as the old one', async (w) => {
  const run = await startTry(w)
  await w.telegram(run.who.presses(run.token))
  const forwarded = marked(run.who)
  forwarded.message.forward_date = 1
  assert.match((await reply(w, forwarded)).text, /Share my phone number button/)
  assert.equal((await run.state()).step, 'share')
  await w.telegram(marked(run.who))
  assert.match((await reply(w, run.who.shares(PHONE, 666001, null))).text, /Hide sender/)
  assert.deepEqual([(await run.state()).step, setting(w, SWITCH), setting(w, TRIED)], ['forward', null, null])
})

check('two messages at the same moment: only one of them moves the try', async (w) => {
  const run = await startTry(w)
  await w.telegram(run.who.presses(run.token))
  w.beforeNext = ['UPDATE settings SET value', () => w.telegram(marked(run.who))]
  assert.equal((await reply(w, unmarked(run.who))).text, 'Telegram sign-in is not available right now.')
  assert.equal((await run.state()).step, 'forward')
})

check('a try replaced by a newer one while it finishes leaves no proof', async (w) => {
  const run = await startTry(w)
  await w.telegram(run.who.presses(run.token))
  await w.telegram(marked(run.who))
  w.beforeNext = ['UPDATE settings SET value', () => run.admin.post('/api/portal-telegram/try', {})]
  assert.equal((await reply(w, unmarked(run.who))).text, 'Telegram sign-in is not available right now.')
  assert.deepEqual([setting(w, SWITCH), setting(w, TRIED)], [null, null])
})

check('a refusal is noted once in ten minutes, with no number, token or Telegram id', async (w) => {
  const notes = () => w.rows("SELECT user_id, details FROM audit_logs WHERE action = 'step_up_refused'")
  const sokha = person(5550001)
  const browser = w.browser()
  const { token } = await browser.start()
  await w.telegram(sokha.presses(token))
  await w.telegram(unmarked(sokha))
  await w.telegram(unmarked(sokha))
  await w.telegram(sokha.shares(PHONE, 666001))
  await w.telegram(sokha.presses('A'.repeat(51)))
  assert.deepEqual(notes().map((row) => JSON.parse(row.details).reason).sort(), ['foreign_card', 'no_mark', 'old_link'])
  const text = JSON.stringify(notes())
  assert.doesNotMatch(text, DIGITS)
  for (const secret of [token, '5550001', '666001']) assert.equal(text.includes(secret), false, secret)
}, { switchValue: 'true' })

// One planted fault each: the named check has to turn red with it.
const GATE = 'lib/portalTelegramGate.ts'
const THIRD = 'the try takes no forwarded card as the button, and no other person\'s card as the old one'
const FAULTS = [
  ['step 3 takes another person\'s card', THIRD, { [GATE]: [['if (!own || update.messageId === current.card)', 'if (update.messageId === current.card)']] }],
  ['step 2 takes a forwarded card', THIRD, { [GATE]: [['if (!own || update.forwarded)', 'if (!own)']] }],
  ['two messages both save', 'two messages at the same moment: only one of them moves the try', { [GATE]: [['WHERE key = @key AND value = @previous', 'WHERE key = @key AND @previous IS NOT NULL']] }],
  ['the proof is written for a replaced try', 'a try replaced by a newer one while it finishes leaves no proof', { [GATE]: [["'WHERE EXISTS (SELECT 1 FROM settings WHERE key = @key AND value = @next)'", "'WHERE @next IS NOT NULL'"]] }],
  ['another bot leaves the running try', 'another bot puts the sign-in off until it is tried again; the same bot keeps it on', { 'routes/portalTelegramSetup.ts': [['key IN (@tried_key, @try_key)', 'key IN (@tried_key, @tried_key)']] }],
]

async function main() {
  const world = await createSigninWorld({}, SOURCE_ROOT)
  let failed = 0
  for (const [name, run] of Object.entries(checks)) {
    try {
      await world.run(run, options[name])
      console.log(`PASS ${name}`)
    } catch (error) {
      failed += 1
      console.log(`FAIL ${name}: ${String(error.message).split('\n')[0]}`)
    }
  }
  console.log(`${Object.keys(checks).length - failed} of ${Object.keys(checks).length} passed`)
  for (const [fault, name, edits] of SOURCE_ROOT ? [] : FAULTS) {
    const broken = await createSigninWorld(edits)
    const caught = await broken.run(checks[name], options[name]).then(() => false, () => true)
    if (!caught) failed += 1
    console.log(`${caught ? 'ok  caught' : 'FAIL not caught'}: ${fault}`)
  }
  process.exitCode = failed ? 1 : 0
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
