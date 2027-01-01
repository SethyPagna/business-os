'use strict'
// The Connect button of the Website Editor, through the real Worker, with a stand-in for Telegram's side.
// Run: node scripts/test-portal-telegram-setup-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createSigninWorld, person, SETUP, SWITCH, BOT_KEY, BOT, STAFF_URL, SHOP_URL, WEBHOOK } = require('./harness/telegram-signin-world.cjs')

const STATUS = '/api/portal-telegram'
const CONNECT = '/api/portal-telegram/connect'
const OURS = `${STAFF_URL}${WEBHOOK}`
const ADMIN = { all: true }
// What a passed try leaves behind (test-portal-telegram-try-pure.cjs makes one).
const PROVE = "INSERT INTO settings (key, value) VALUES ('customer_portal_telegram_tried_at', '2026-12-31T00:00:00.000Z')"
const PRIVATE = [SETUP.PORTAL_TELEGRAM_BOT_TOKEN, SETUP.PORTAL_TELEGRAM_WEBHOOK_SECRET, SETUP.PORTAL_ABUSE_HMAC_SECRET]

// Telegram's side: one bot and the address it sends to.
function telegram({ username = 'Example_Test_Bot', url = '', down = false, nameless = false, lastErrorDate } = {}) {
  const bot = { username, url, down, asked: [], set: null }
  const api = async (address, body) => {
    const method = address.split('/').pop()
    assert.equal(address, `https://api.telegram.org/bot${SETUP.PORTAL_TELEGRAM_BOT_TOKEN}/${method}`)
    bot.asked.push(method)
    if (bot.down) throw new TypeError(`fetch failed: ${address}`)
    if (method === 'getMe') return nameless ? { ok: false } : { ok: true, result: { username: bot.username } }
    if (method === 'getWebhookInfo') return { ok: true, result: { url: bot.url, ...(lastErrorDate ? { last_error_date: lastErrorDate, last_error_message: 'Wrong response from the webhook: 404 Not Found' } : {}) } }
    assert.equal(method, 'setWebhook')
    bot.set = body
    bot.url = body.url
    return { ok: true, result: true }
  }
  return { bot, api }
}

async function main() {
  const world = await createSigninWorld()
  const check = async (name, side, options, fn) => {
    await world.run(async (w) => {
      const admin = w.staff('owner', ADMIN)
      const seen = []
      const ask = async (method, path) => { const answer = await admin[method](path); seen.push(answer.text); return answer }
      await fn({ w, status: () => ask('get', STATUS), connect: () => ask('post', CONNECT), admin })
      for (const value of PRIVATE) for (const text of [...seen, ...w.logs, JSON.stringify(w.rows("SELECT * FROM audit_logs WHERE entity = 'portal_telegram'")), JSON.stringify(w.rows("SELECT * FROM settings WHERE key LIKE '%telegram%'"))]) assert.equal(text.includes(value), false, 'a private value left the Worker')
    }, { switchValue: null, bot: null, telegramApi: side?.api, ...options })
    console.log(`ok  ${name}`)
  }

  let side = telegram()
  await check('connect: the bot is told this shop, its secret and what to send; then a customer can sign in', side, {}, async ({ w, status, connect, admin }) => {
    assert.deepEqual((await status()).json, { state: 'not_connected' })
    const answer = await connect()
    assert.equal(answer.status, 200, answer.text)
    assert.equal(answer.json.state, 'connected')
    assert.equal(answer.json.bot, 'Example_Test_Bot', 'the name as Telegram gives it; nobody typed one')
    assert.equal((await admin.post('/api/settings', { [SWITCH]: 'true' })).json.code, 'telegram_try_required', 'connected, not yet tried')
    w.raw.prepare(PROVE).run()
    assert.equal((await admin.post('/api/settings', { [SWITCH]: 'true' })).status, 200)
    w.later(31) // the switch is read again
    assert.equal((await w.browser().get('/api/portal/config')).json.telegramSignin, true)
    assert.match((await w.browser().start()).link, /^https:\/\/t\.me\/Example_Test_Bot\?start=/)
    assert.ok(Date.now() - Date.parse(answer.json.since) < 60e3)
    assert.equal(answer.json.lastErrorAt, null)
    assert.deepEqual(side.bot.set, { url: OURS, secret_token: SETUP.PORTAL_TELEGRAM_WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true })
    assert.equal((await w.telegram(person(5550001).writes('hi'), { secret: side.bot.set.secret_token })).status, 200, 'what Telegram was told is what the shop lets in')
    assert.equal(w.rows("SELECT COUNT(*) AS n FROM audit_logs WHERE entity = 'portal_telegram' AND user_name = 'owner'")[0].n, 1)
    assert.deepEqual((await status()).json, answer.json)
  })

  // A switch that is on is not enough: no customer meets a button that leads nowhere, or to a bot of before.
  for (const [name, bot] of [['the switch on, no bot connected yet: no button', null], ['the token changed to another bot: no button until it is connected', BOT.replace('123456', '654321')]]) {
    side = telegram({ url: bot ? OURS : '' })
    await check(name, side, { switchValue: 'true', bot, settings: { customer_portal_telegram_connected_at: '2026-12-19T00:00:00.000Z' } }, async ({ w, status, connect }) => {
      assert.equal('telegramSignin' in (await w.browser().get('/api/portal/config')).json, false)
      assert.equal((await w.browser().post('/api/portal/auth/telegram/start', { acceptTerms: true, ageConfirmed: true, locale: 'en' })).status, 404)
      assert.deepEqual((await status()).json, { state: 'not_connected' })
      assert.equal((await connect()).json.state, 'connected')
      assert.deepEqual(w.rows('SELECT value FROM settings WHERE key = ?', BOT_KEY), [{ value: '123456:Example_Test_Bot' }])
    })
  }

  for (const [name, options, setup, state] of [
    ['a bot that already serves another address is left alone', { url: 'https://admin.other-shop.example/api/portal/telegram/webhook' }, {}, 'used_elsewhere'],
    ['a shop that names its bot in the settings file: another bot is left alone', { username: 'some_other_bot' }, { PORTAL_TELEGRAM_BOT_USERNAME: 'example_test_bot' }, 'other_bot'],
    ['Telegram does not say which bot it is: nothing is connected', { nameless: true }, {}, 'unreachable'],
    ['the staff bot is never used', {}, { TELEGRAM_BOT_TOKEN: SETUP.PORTAL_TELEGRAM_BOT_TOKEN.replace('TEST', 'ANOTHER') }, 'staff_bot'],
    ['a shop that set nothing up', {}, null, 'not_ready'],
    ['a staff address that is not https', {}, { BUSINESS_OS_ADMIN_URL: 'http://admin.example.test' }, 'not_ready'],
  ]) {
    side = telegram(options)
    await check(name, side, { setup: setup === null ? {} : { ...SETUP, ...setup } }, async ({ w, connect }) => {
      const answer = await connect()
      assert.equal(answer.json.state, state)
      assert.deepEqual(w.rows("SELECT key FROM settings WHERE key LIKE 'customer_portal_telegram%'"), [])
      assert.equal(side.bot.set, null)
      assert.equal(answer.text.includes('other-shop'), false)
      if (state === 'staff_bot' || state === 'not_ready') assert.deepEqual(side.bot.asked, [], 'Telegram is not even asked')
    })
  }

  side = telegram({ down: true })
  await check('Telegram does not answer: said so, nothing stored', side, {}, async ({ w, status, connect }) => {
    assert.equal((await status()).json.state, 'unreachable')
    assert.equal((await connect()).json.state, 'unreachable')
    assert.deepEqual(w.rows("SELECT key FROM settings WHERE key LIKE 'customer_portal_telegram%'"), [])
  })

  const failed = Math.floor(Date.UTC(2026, 11, 20, 3) / 1000)
  side = telegram({ url: OURS, lastErrorDate: failed })
  await check('a failure Telegram reports is shown by its time only, and one from before the connection is over', side, { bot: BOT, settings: { customer_portal_telegram_connected_at: '2026-12-19T00:00:00.000Z' } }, async ({ status, connect }) => {
    assert.deepEqual((await status()).json, { state: 'connected', bot: 'example_test_bot', since: '2026-12-19T00:00:00.000Z', lastErrorAt: '2026-12-20T03:00:00.000Z' })
    assert.equal((await connect()).json.lastErrorAt, null)
  })

  side = telegram()
  await check('for anybody but an administrator the address does not exist', side, {}, async ({ w }) => {
    const nothing = await w.send(`${STAFF_URL}/api/no-such-address`)
    const people = [w.staff('sok', { settings: true, customer_portal: true, contacts: true }), { get: (path) => w.send(`${STAFF_URL}${path}`), post: (path) => w.send(`${STAFF_URL}${path}`, { method: 'POST' }) }]
    for (const someone of people) for (const answer of [await someone.get(STATUS), await someone.post(CONNECT, {})]) {
      assert.deepEqual([answer.status, answer.text, answer.headers], [nothing.status, nothing.text, nothing.headers])
    }
    assert.equal((await w.send(`${SHOP_URL}${STATUS}`)).status, 404)
    assert.deepEqual(side.bot.asked, [])
  })

  const connected = { bot: BOT, settings: { customer_portal_telegram_connected_at: '2026-12-19T00:00:00.000Z' } }
  await check('only an administrator turns the switch, or says which bot customers are sent to', telegram(), connected, async ({ w, admin }) => {
    w.raw.prepare(PROVE).run()
    const turnOn = { [SWITCH]: 'true' }
    const sok = w.staff('sok', { settings: true, customer_portal: true })
    for (const change of [turnOn, { [BOT_KEY]: '123456:a_bot_of_my_own' }]) {
      const refused = await sok.post('/api/settings', change)
      assert.deepEqual([refused.status, refused.json.code], [403, 'admin_control_setting_required'])
    }
    assert.equal((await sok.post('/api/settings', { customer_portal_telegram_connected_at: '2026-12-28T00:00:00.000Z' })).status, 403)
    const ownLink = await sok.post('/api/settings', { customer_portal_telegram: 'https://t.me/the_shop_itself', customer_portal_telegram_label: 'Our channel' })
    assert.equal(ownLink.status, 200, `the shop's own Telegram link belongs to whoever edits the website: ${ownLink.text}`)
    assert.equal((await admin.post('/api/settings', turnOn)).status, 200)
    assert.deepEqual(w.rows('SELECT value FROM settings WHERE key = ?', SWITCH), [{ value: 'true' }])
  })

  // The privacy text promises: no advertising through the sign-in bot. It only answers the person who writes, in the answer to Telegram's own call.
  side = telegram({ url: OURS })
  await check('the bot sends nothing on its own: sign-ins, what staff do and the timed jobs ask Telegram nothing', side, { switchValue: 'true', bot: BOT }, async ({ w, admin }) => {
    const sokha = person(5550001, { first_name: 'Sokha' })
    const answered = async (update) => {
      const answer = (await w.telegram(update)).json
      if (answer.method === 'sendMessage') assert.equal(answer.chat_id, sokha.id, 'the answer goes to the person who wrote')
      else assert.equal(answer.method, 'answerCallbackQuery')
      return answer
    }
    for (const again of [false, true]) {
      const visitor = w.browser()
      const started = await visitor.start()
      const reply = await answered(sokha.presses(started.token))
      await answered(again ? sokha.taps(reply.reply_markup.inline_keyboard[0].find((each) => each.text === String(started.code)).callback_data) : sokha.shares('+855 12 345 678'))
      assert.deepEqual(await visitor.poll(), { status: 'signed_in' })
    }
    w.raw.prepare("INSERT INTO customers (id, name, phone, phone_normalized) VALUES (701, 'Sokha Chan', '012345678', '012345678')").run()
    const { id } = w.rows('SELECT id FROM portal_accounts')[0]
    for (const [version, action] of ['link', 'pause', 'resume', 'unlink', 'new_telegram', 'close'].entries()) {
      assert.equal((await admin.post(`/api/portal-members/${id}/actions`, { action, version, customerId: 701 })).status, 200, action)
    }
    for (const cron of ['*/5 * * * *', '*/15 * * * *', '17 */3 * * *']) for (let tick = 0; tick < 30; tick += 1) { w.later(6 * 3600); await w.cron(cron) }
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM portal_sessions')[0].n, 0, 'control: the timed jobs ran, the ended sessions are cleaned up')
    assert.deepEqual(side.bot.asked, [])
  })

  const src = path.join(__dirname, '..', 'src')
  const naming = fs.readdirSync(src, { recursive: true }).map(String).filter((file) => file.endsWith('.ts') && fs.readFileSync(path.join(src, file), 'utf8').includes('PORTAL_TELEGRAM_BOT_TOKEN')).map((file) => file.replaceAll('\\', '/')).sort()
  assert.deepEqual(naming, ['lib/ephemeralRetention.ts', 'lib/portalTelegramGate.ts', 'lib/portalTelegramToken.ts', 'routes/portalTelegramSetup.ts'], 'who holds the token of the customers\' bot')
  const read = (file) => fs.readFileSync(path.join(src, file), 'utf8')
  for (const file of [...naming.slice(1, 3), 'routes/portalTelegram.ts']) assert.doesNotMatch(read(file), /\bfetch\(/, `${file} calls nobody`)
  const setup = read('routes/portalTelegramSetup.ts')
  assert.equal(setup.match(/\bfetch\(/g).length, 1)
  assert.deepEqual([...setup.matchAll(/askTelegram<[^>]*>\(env, '(\w+)'/g)].map((match) => match[1]).sort(), ['getMe', 'getWebhookInfo', 'setWebhook'], 'the Connect button asks and connects; it sends no message')
  console.log('ok  only the Connect button calls Telegram with the token of the customers\' bot, and it sends no message')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
