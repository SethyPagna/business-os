'use strict'
// Customers sign in with Telegram on both databases: one story, from the first sign-in to the closed account, is played on D1 and then with
// Turso selected (the real driver, over the stand-in server of harness/fake_hrana_server.cjs). Every answer and every row left behind must be the same.
// The statements that could differ: RETURNING inside a batch, `meta.changes` as the winner of a race, a UNIQUE refusal, and the trigger on closing.
// Run: node scripts/test-portal-telegram-turso-pure.cjs
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { bootBackendWorld } = require('./harness/db_backend_world.cjs')
const { browser, person, SETUP, SWITCH, BOT_KEY, BOT, SHOP_URL, STAFF_URL, WEBHOOK, TELEGRAM_IP } = require('./harness/telegram-signin-world.cjs')

const MEMBERS = '/api/portal-members'
const PHONE = '+855 12 345 678'

async function play(backend) {
  const world = await bootBackendWorld({ backend, seed: false, env: { ...SETUP, BUSINESS_OS_PUBLIC_URL: SHOP_URL, BUSINESS_OS_ADMIN_URL: STAFF_URL } })
  try {
    const story = []
    const tell = (what, value) => { story.push([what, value]); return value }
    const put = (sql, ...values) => world.db.prepare(sql).bind(...values).run()

    const send = async (url, { method = 'GET', headers = {}, body } = {}) => {
      const response = await world.request(new Request(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
      const text = await response.text()
      let json = null
      try { json = JSON.parse(text) } catch { /* not JSON */ }
      return { status: response.status, text, json, cookies: response.headers.getSetCookie(), header: (name) => response.headers.get(name) }
    }
    const telegram = async (update) => {
      const answer = await send(`${STAFF_URL}${WEBHOOK}`, { method: 'POST', body: update, headers: { 'content-type': 'application/json', 'cf-connecting-ip': TELEGRAM_IP, 'x-telegram-bot-api-secret-token': SETUP.PORTAL_TELEGRAM_WEBHOOK_SECRET } })
      assert.equal(answer.status, 200, `${backend}: ${answer.text}`)
      return answer.json
    }
    // The time in the bot's words is not part of the comparison.
    const words = (answer) => answer.text.replace(/\d{1,2}:\d{2}/g, 'HH:MM')
    const staffToken = 'NOT-A-REAL-staff'
    await put("INSERT INTO users(id, username, name, password, permissions, is_active, organization_id) VALUES(801, 'sok', 'Sok', 'x', '{\"contacts\":true}', 1, ?)", world.orgId)
    await put("INSERT INTO user_sessions(user_id, token_hash, device_name, device_tz, expires_at, last_seen_at) VALUES(801, ?, 'Test Device', 'Asia/Phnom_Penh', '2099-01-01T00:00:00.000Z', datetime('now'))", createHash('sha256').update(staffToken).digest('hex'))
    const staff = (method, path, body) => send(`${STAFF_URL}${path}`, { method, body, headers: { origin: STAFF_URL, 'sec-fetch-site': 'same-origin', cookie: `bos_session=${staffToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) } })
    const listed = async () => { const answer = await staff('GET', MEMBERS); assert.equal(answer.status, 200, `${backend}: ${answer.text}`); return answer.json.items[0] }
    const act = async (action, more = {}) => {
      const member = await listed()
      const answer = await staff('POST', `${MEMBERS}/${member.id}/actions`, { action, version: member.version, ...more })
      const { status, version, telegram: signsIn, customer } = answer.json.member ?? {}
      return tell(`staff: ${action}`, { answer: answer.status, code: answer.json.code, status, version, signsIn, customer })
    }

    await put("INSERT INTO settings(key, value) VALUES('business_name', 'Example Shop'), (?, 'true'), (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", SWITCH, BOT_KEY, BOT)
    await put("INSERT INTO customers(id, name, phone, phone_normalized, membership_number) VALUES(701, 'Sokha Chan', '012345678', '012345678', 'LC-9701')")

    const join = async (what, who, phone = PHONE) => {
      const visitor = browser({ send })
      const { token } = await visitor.start()
      const question = words(await telegram(who.presses(token)))
      const reply = words(await telegram(who.shares(phone)))
      tell(what, { question, reply, page: await visitor.poll(), name: (await visitor.me())?.account?.name ?? null })
      return visitor
    }
    const again = async (what, who) => {
      const visitor = browser({ send })
      const started = await visitor.start()
      const question = await telegram(who.presses(started.token))
      const button = question.reply_markup?.inline_keyboard?.[0].find((each) => each.text === String(started.code))
      const taps = button ? [words(await telegram(who.taps(button.callback_data))), words(await telegram(who.taps(button.callback_data)))] : []
      // Asked twice: the second time the browser is signed in already, and no second session is made.
      const pages = [await visitor.poll(), await visitor.poll()]
      const open = (await world.all("SELECT COUNT(*) AS n FROM portal_sessions WHERE revoked_at IS NULL AND length(token_hash) = 64"))[0].n
      tell(what, { question: words(question), taps, pages, open, name: (await visitor.me())?.account?.name ?? null })
      return visitor
    }

    const sokha = person(5550001, { first_name: 'Sokha' })
    const phone = await join('a new customer', sokha)
    const pc = await again('the same customer, on the PC', sokha)
    await join('a stranger with the same number', person(5550002, { first_name: 'Other' }))
    tell('devices', (await pc.get('/api/portal/account/devices')).json)
    tell('sign out others', (await pc.post('/api/portal/account/devices/sign-out-others')).json)
    tell('the phone after it', (await phone.me())?.account ?? null)
    tell('the PC after it', (await pc.me()).account.name)

    await act('link', { customerId: 701, note: 'at the till' })
    const stale = await staff('POST', `${MEMBERS}/${(await listed()).id}/actions`, { action: 'pause', version: 0 })
    tell('an old page of staff', [stale.status, stale.json.code])
    // Someone else's step landed between the read and the write: the unique line refuses, and the whole batch is taken back.
    const before = await listed()
    await put(`CREATE TRIGGER someone_else_was_first AFTER UPDATE OF link_version ON portal_accounts BEGIN
      INSERT INTO portal_member_events(account_id, link_version, action, user_id, created_at) VALUES(NEW.id, NEW.link_version, 'pause', 801, '2026-12-28T00:00:00.000Z'); END`)
    await act('pause')
    tell('nothing of it stayed', { same: JSON.stringify(await listed()) === JSON.stringify(before) })
    await put('DROP TRIGGER someone_else_was_first')
    await act('pause')
    tell('paused: the PC', (await pc.me())?.account ?? null)
    await again('paused: signing in', sokha)
    await act('resume')
    await act('new_telegram')
    await join('the same number on a new Telegram', person(5550003, { first_name: 'Sokha new' }))
    tell('the history', (await staff('GET', `${MEMBERS}/${(await listed()).id}/history`)).json.items.map((each) => [each.action, each.userName, each.note, each.customerBefore, each.customerAfter]))
    await act('close')

    const rows = {
      members: await world.all('SELECT name, phone, status, contact_id, link_version, telegram_user_id, telegram_verified_at IS NOT NULL AS proved, password_hash FROM portal_accounts ORDER BY id'),
      sessions: await world.all('SELECT account_id, revoked_at IS NOT NULL AS ended, length(token_hash) AS length FROM portal_sessions ORDER BY id'),
      pending: await world.all('SELECT COUNT(*) AS n FROM portal_telegram_pending'),
      events: await world.all('SELECT account_id, link_version, action, customer_before, customer_after, user_id, note FROM portal_member_events ORDER BY id'),
    }
    return { story, rows, poisoned: world.poisonedUses.length, pipelines: world.server.stats.pipelines, errors: world.errors }
  } finally { world.close() }
}

async function main() {
  const d1 = await play('d1')
  const told = Object.fromEntries(d1.story)
  assert.deepEqual(told['a new customer'].page, { status: 'signed_in' }, JSON.stringify(told['a new customer']))
  assert.deepEqual(told['the same customer, on the PC'].pages[0], { status: 'signed_in' }, JSON.stringify(told['the same customer, on the PC']))
  assert.equal(told['the same customer, on the PC'].open, 2, 'the phone and the PC: one session each')
  assert.match(told['the same customer, on the PC'].taps[1], /already used/)
  assert.equal(told['a stranger with the same number'].name, null)
  assert.equal(told['the phone after it'], null)
  assert.deepEqual(told['an old page of staff'], [409, 'member_changed'])
  assert.deepEqual([d1.story.find(([what]) => what === 'staff: pause')[1].code, told['nothing of it stayed']], ['member_changed', { same: true }])
  assert.equal(told['paused: signing in'].name, null)
  assert.equal(told['the same number on a new Telegram'].name, 'Sokha', 'the same account, with its name')
  assert.deepEqual([d1.rows.members.length, d1.rows.members[0].status, d1.rows.members[0].phone, d1.rows.members[0].telegram_user_id], [1, 'closed', null, null], 'closing cleared the phone and the Telegram number')
  assert.deepEqual(d1.rows.events.map((each) => each.action), ['link', 'pause', 'resume', 'new_telegram', 'close'])
  console.log(`PASS the whole story on D1: ${d1.story.length} steps`)

  const turso = await play('turso')
  assert.equal(turso.poisoned, 0, 'nothing asked D1')
  assert.ok(turso.pipelines > 50, `the story ran on the Turso driver (${turso.pipelines} calls)`)
  assert.deepEqual(turso.story, d1.story)
  assert.deepEqual(turso.rows, d1.rows)
  assert.deepEqual([d1.errors, turso.errors], [[], []])
  console.log(`PASS the same story with Turso selected: the same answers, the same rows, nothing asked D1 (${turso.pipelines} calls)`)
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
