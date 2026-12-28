'use strict'
// The Connect button of the Website Editor, through the real Worker, with a stand-in for Telegram's side.
// Run: node scripts/test-portal-telegram-setup-pure.cjs
const assert = require('node:assert/strict')
const { createSigninWorld, person, SETUP, SWITCH, STAFF_URL, SHOP_URL, WEBHOOK } = require('./harness/telegram-signin-world.cjs')

const STATUS = '/api/portal-telegram'
const CONNECT = '/api/portal-telegram/connect'
const OURS = `${STAFF_URL}${WEBHOOK}`
const ADMIN = { all: true }
const PRIVATE = [SETUP.PORTAL_TELEGRAM_BOT_TOKEN, SETUP.PORTAL_TELEGRAM_WEBHOOK_SECRET, SETUP.PORTAL_ABUSE_HMAC_SECRET]

// Telegram's side: one bot and the address it sends to.
function telegram({ username = 'Example_Test_Bot', url = '', down = false, lastErrorDate } = {}) {
  const bot = { username, url, down, asked: [], set: null }
  const api = async (address, body) => {
    const method = address.split('/').pop()
    assert.equal(address, `https://api.telegram.org/bot${SETUP.PORTAL_TELEGRAM_BOT_TOKEN}/${method}`)
    bot.asked.push(method)
    if (bot.down) throw new TypeError(`fetch failed: ${address}`)
    if (method === 'getMe') return { ok: true, result: { username: bot.username } }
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
    }, { switchValue: null, telegramApi: side?.api, ...options })
    console.log(`ok  ${name}`)
  }

  let side = telegram()
  await check('connect: the bot is told this shop, its secret and what to send; then a customer can sign in', side, {}, async ({ w, status, connect }) => {
    assert.deepEqual((await status()).json, { state: 'not_connected', bot: 'example_test_bot' })
    const answer = await connect()
    assert.equal(answer.status, 200, answer.text)
    assert.equal(answer.json.state, 'connected')
    assert.ok(Date.now() - Date.parse(answer.json.since) < 60e3)
    assert.equal(answer.json.lastErrorAt, null)
    assert.deepEqual(side.bot.set, { url: OURS, secret_token: SETUP.PORTAL_TELEGRAM_WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true })
    assert.equal((await w.telegram(person(5550001).writes('hi'), { secret: side.bot.set.secret_token })).status, 200, 'what Telegram was told is what the shop lets in')
    assert.equal(w.rows("SELECT COUNT(*) AS n FROM audit_logs WHERE entity = 'portal_telegram' AND user_name = 'owner'")[0].n, 1)
    assert.deepEqual((await status()).json, answer.json)
  })

  for (const [name, options, setup, state] of [
    ['a bot that already serves another address is left alone', { url: 'https://admin.other-shop.example/api/portal/telegram/webhook' }, {}, 'used_elsewhere'],
    ['another bot than the one in the settings file is left alone', { username: 'some_other_bot' }, {}, 'other_bot'],
    ['the staff bot is never used', {}, { TELEGRAM_BOT_TOKEN: SETUP.PORTAL_TELEGRAM_BOT_TOKEN.replace('TEST', 'ANOTHER') }, 'staff_bot'],
    ['a shop that set nothing up', {}, null, 'not_ready'],
    ['a staff address that is not https', {}, { BUSINESS_OS_ADMIN_URL: 'http://admin.example.test' }, 'not_ready'],
  ]) {
    side = telegram(options)
    await check(name, side, { setup: setup === null ? {} : { ...SETUP, ...setup } }, async ({ w, connect }) => {
      const answer = await connect()
      assert.equal(answer.json.state, state)
      assert.deepEqual(w.rows("SELECT key FROM settings WHERE key LIKE '%telegram_connected%'"), [])
      assert.equal(side.bot.set, null)
      assert.equal(answer.text.includes('other-shop'), false)
      if (state === 'staff_bot' || state === 'not_ready') assert.deepEqual(side.bot.asked, [], 'Telegram is not even asked')
    })
  }

  side = telegram({ down: true })
  await check('Telegram does not answer: said so, nothing stored', side, {}, async ({ w, status, connect }) => {
    assert.equal((await status()).json.state, 'unreachable')
    assert.equal((await connect()).json.state, 'unreachable')
    assert.deepEqual(w.rows("SELECT key FROM settings WHERE key LIKE '%telegram_connected%'"), [])
  })

  const failed = Math.floor(Date.UTC(2026, 11, 20, 3) / 1000)
  side = telegram({ url: OURS, lastErrorDate: failed })
  await check('a failure Telegram reports is shown by its time only, and one from before the connection is over', side, { settings: { customer_portal_telegram_connected_at: '2026-12-19T00:00:00.000Z' } }, async ({ status, connect }) => {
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

  await check('only an administrator turns the switch', telegram(), {}, async ({ w, admin }) => {
    const turnOn = { [SWITCH]: 'true' }
    const refused = await w.staff('sok', { settings: true, customer_portal: true }).post('/api/settings', turnOn)
    assert.deepEqual([refused.status, refused.json.code], [403, 'admin_control_setting_required'])
    assert.equal((await admin.post('/api/settings', turnOn)).status, 200)
    assert.deepEqual(w.rows('SELECT value FROM settings WHERE key = ?', SWITCH), [{ value: 'true' }])
  })
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
