'use strict'
// Contacts > Members: what staff see of the people who signed in on the website, and what each action does to them, through the real
// Worker. The last part plants one fault at a time and expects the check of that name to fail.
// Run: node scripts/test-portal-members-pure.cjs
const assert = require('node:assert/strict')
const { createSigninWorld, person } = require('./harness/telegram-signin-world.cjs')

const MEMBERS = '/api/portal-members'
const EDITOR = { contacts: true }
const VIEWER = { contacts: true, 'contacts:edit': false, 'contacts:add': false }

const says = (answer, text) => { assert.equal(answer.status, 200, answer.text); assert.match(answer.json.text, text); return answer.json }

// A customer of the website joins with Telegram; `phone` is the number Telegram proves.
async function join(w, id, name, phone) {
  const who = person(id, { first_name: name })
  const browser = w.browser()
  const { token } = await browser.start()
  says(await w.telegram(who.presses(token)), /share your phone number/)
  const reply = (await w.telegram(who.shares(phone))).json.text
  const { status } = await browser.poll()
  return { who, browser, reply, status }
}
const customer = (w, id, name, phone, extra = {}) => w.raw.prepare('INSERT INTO customers (id, name, phone, phone_normalized, membership_number, is_anonymous) VALUES (?, ?, ?, ?, ?, ?)')
  .run(id, name, phone, phone, extra.number ?? `LC-9${id}`, extra.anonymous ? 1 : 0)
const list = async (staff, query = '') => { const answer = await staff.get(`${MEMBERS}${query}`); assert.equal(answer.status, 200, answer.text); return answer.json.items }
const act = (staff, member, action, more = {}) => staff.post(`${MEMBERS}/${member.id}/actions`, { action, version: member.version, ...more })
const done = (answer) => { assert.equal(answer.status, 200, answer.text); return answer.json.member }
const refused = (answer, code) => { assert.equal(answer.status, 409, answer.text); assert.equal(answer.json.code, code) }
const history = async (staff, member) => (await staff.get(`${MEMBERS}/${member.id}/history`)).json.items

const checks = {}

checks['the list: who joined, one proposal by the proved phone, filters and search'] = async (w) => {
  const staff = w.staff('sok', EDITOR)
  customer(w, 701, 'Sokha Chan', '012345678')
  customer(w, 702, 'Same Phone', '012345678')
  customer(w, 703, 'Walk-in', '012999888', { anonymous: true })
  await join(w, 5550001, 'Sokha', '+855 12 345 678')
  await join(w, 5550002, 'Dara', '+855 12 999 888')
  const [dara, sokha] = await list(staff)
  assert.deepEqual([dara.name, sokha.name], ['Dara', 'Sokha'], 'the newest first')
  assert.deepEqual(sokha.suggestions, [{ id: 701, name: 'Sokha Chan', number: 'LC-9701' }, { id: 702, name: 'Same Phone', number: 'LC-9702' }])
  assert.deepEqual(dara.suggestions, [], 'the shop account for walk-ins is nobody')
  assert.equal(sokha.phone, '012345678')
  assert.match(sokha.memberCode, /^W-/)
  assert.equal(sokha.telegram, true)
  for (const [query, names] of [['?state=unlinked', ['Dara', 'Sokha']], ['?state=linked', []], ['?q=sok', ['Sokha']], ['?q=012%20999%20888', ['Dara']], [`?q=${sokha.memberCode.toLowerCase()}`, ['Sokha']], ['?page=2', []]]) {
    assert.deepEqual((await list(staff, query)).map((each) => each.name), names, query)
  }
  assert.equal((await staff.get(`${MEMBERS}?state=x`)).status, 400)
  for (const address of [MEMBERS, `${MEMBERS}/${sokha.id}/history`]) assert.equal((await staff.get(address)).header('cache-control'), 'private, no-store', address)
  const { calls } = await w.measure(() => list(staff))
  assert.ok(calls.filter((call) => call.some((sql) => sql.includes('portal_accounts'))).length <= 2, 'one read for the list, one for all proposals')
}

checks['last seen is the last visit, not the sign-in; empty when no device is signed in'] = async (w) => {
  const { browser } = await join(w, 5550001, 'Sokha', '+855 12 345 678')
  w.later(3 * 86400)
  assert.ok((await browser.me()).account)
  const staff = w.staff('sok', EDITOR)
  const seen = async () => (await list(staff))[0].lastSeenAt
  assert.ok(Math.abs(Date.parse(await seen()) - Date.now()) < 60e3, `three days after the sign-in: ${await seen()}`)
  w.raw.prepare('DELETE FROM portal_sessions').run()
  assert.equal(await seen(), null)
}

checks['link and unlink: one tap, the customer record is not touched, the history says who and when'] = async (w) => {
  const staff = w.staff('sok', EDITOR)
  customer(w, 701, 'Sokha Chan', '012345678')
  const record = () => JSON.stringify(w.rows('SELECT * FROM customers WHERE id = 701'))
  const before = record()
  const { browser } = await join(w, 5550001, 'Sokha', '+855 12 345 678')
  const [member] = await list(staff)
  const linked = done(await act(staff, member, 'link', { customerId: 701, note: 'at the till' }))
  assert.deepEqual(linked.customer, { id: 701, name: 'Sokha Chan', number: 'LC-9701', phone: '012345678' })
  assert.deepEqual(linked.suggestions, [])
  assert.ok((await browser.me()).account, 'the member stays signed in')
  const free = done(await act(staff, linked, 'unlink'))
  assert.equal(free.customer, null)
  assert.equal(record(), before)
  const events = await history(staff, member)
  assert.deepEqual(events.map((each) => [each.action, each.userName, each.note, each.customerBefore, each.customerAfter]),
    [['unlink', 'sok', null, 'Sokha Chan', null], ['link', 'sok', 'at the till', null, 'Sokha Chan']])
  w.raw.prepare("UPDATE users SET username = 'sokun' WHERE username = 'sok'").run()
  assert.equal((await history(staff, member))[0].userName, 'sokun', 'a staff member who was renamed is shown by the name of today')
}

checks['a member is linked only to a customer with the phone Telegram proved'] = async (w) => {
  const staff = w.staff('sok', EDITOR)
  customer(w, 701, 'Sokha Chan', '012345678')
  customer(w, 702, 'Another Person', '012000999')
  await join(w, 5550001, 'Sokha', '+855 12 345 678')
  const [member] = await list(staff)
  refused(await act(staff, member, 'link', { customerId: 702 }), 'member_link_refused')
  refused(await act(staff, member, 'link', { customerId: 4040 }), 'member_link_refused')
  w.raw.prepare("INSERT INTO portal_accounts (id, name, phone, member_code, status) VALUES (90, 'Typed', '012000999', 'W-7KQ4-M9XD', 'active')").run()
  const typed = (await list(staff)).find((each) => each.id === 90)
  assert.deepEqual(typed.suggestions, [], 'a number somebody typed proves nothing')
  refused(await act(staff, typed, 'link', { customerId: 702 }), 'member_link_refused')
  assert.equal((await staff.post(`${MEMBERS}/${member.id}/actions`, { action: 'link', version: member.version })).status, 400)
  assert.deepEqual(w.rows('SELECT COUNT(*) AS n FROM portal_member_events'), [{ n: 0 }])
}

checks['two people at once: the first counts, the second is told'] = async (w) => {
  const [sok, dara] = [w.staff('sok', EDITOR), w.staff('dara', EDITOR)]
  customer(w, 701, 'Sokha Chan', '012345678')
  await join(w, 5550001, 'Sokha', '+855 12 345 678')
  const [member] = await list(sok)
  // Dara has read the member; before she writes, Sok pauses them.
  let first = null
  w.beforeNext = ['UPDATE portal_accounts SET contact_id', async () => { first = await act(sok, member, 'pause') }]
  const second = await act(dara, member, 'link', { customerId: 701 })
  done(first)
  refused(second, 'member_changed')
  refused(await act(dara, member, 'close'), 'member_changed')
  assert.deepEqual((await history(sok, member)).map((each) => [each.action, each.userName]), [['pause', 'sok']])
  const [now] = await list(sok)
  assert.deepEqual([now.status, now.customer], ['suspended', null])
}

// test-portal-members-after-restore-pure.cjs makes such a state with a real backup.
checks['a history that is ahead of the member, as an older backup leaves it: every step works, and of two people at once the second is still told'] = async (w) => {
  const [sok, dara] = [w.staff('sok', EDITOR), w.staff('dara', EDITOR)]
  await join(w, 5550001, 'Sokha', '+855 12 345 678')
  const [joined] = await list(sok)
  done(await act(sok, done(await act(sok, joined, 'pause')), 'resume'))
  w.raw.prepare('UPDATE portal_accounts SET link_version = 0').run()

  const [member] = await list(sok)
  let first = null
  w.beforeNext = ['UPDATE portal_accounts SET status', async () => { first = await act(sok, member, 'pause') }]
  const second = await act(dara, member, 'close')
  const paused = done(first)
  refused(second, 'member_changed')
  refused(await act(dara, member, 'close'), 'member_changed')
  assert.deepEqual([paused.status, paused.version], ['suspended', 3], 'the number after the newest line')
  assert.deepEqual((await history(sok, member)).map((each) => each.action), ['pause', 'resume', 'pause'])
  done(await act(dara, done(await act(sok, done(await act(sok, paused, 'resume')), 'new_telegram')), 'close'))
}

checks['two members, one customer: the customer belongs to the first'] = async (w) => {
  const staff = w.staff('sok', EDITOR)
  customer(w, 701, 'Sokha Chan', '012345678')
  await join(w, 5550001, 'Sokha', '+855 12 345 678')
  const [member] = await list(staff)
  w.beforeNext = ['UPDATE portal_accounts SET contact_id', async () => {
    w.raw.prepare("INSERT INTO portal_accounts (id, name, member_code, status, contact_id) VALUES (91, 'First', 'W-7KQ4-M9XD', 'active', 701)").run()
  }]
  refused(await act(staff, member, 'link', { customerId: 701 }), 'member_changed')
  assert.deepEqual(w.rows('SELECT contact_id FROM portal_accounts WHERE id = ?', member.id), [{ contact_id: null }])
  assert.deepEqual(await history(staff, member), [])
}

checks['pause and resume: a paused member is out at once, and back at once'] = async (w) => {
  const staff = w.staff('sok', EDITOR)
  const { who, browser } = await join(w, 5550001, 'Sokha', '+855 12 345 678')
  const [member] = await list(staff)
  assert.equal((await staff.get(`${MEMBERS}/${member.id}/history`)).json.devices, 1)
  assert.ok(Date.now() - Date.parse(member.phoneProvedAt) < 60e3)
  const paused = done(await act(staff, member, 'pause'))
  assert.equal(paused.status, 'suspended')
  assert.equal((await browser.me()).account, null)
  says(await w.telegram(who.presses((await w.browser().start()).token)), /paused\. Contact the shop/)
  assert.deepEqual((await list(staff, '?state=paused')).map((each) => each.id), [member.id])
  refused(await act(staff, paused, 'pause'), 'member_pause_refused')
  done(await act(staff, paused, 'resume'))
  assert.ok((await browser.me()).account)
}

checks['a lost Telegram: after staff checked the person, the same phone opens the same account, once and within a day'] = async (w) => {
  const staff = w.staff('sok', EDITOR)
  customer(w, 701, 'Sokha Chan', '012345678')
  const { browser } = await join(w, 5550001, 'Sokha', '+855 12 345 678')
  const [member] = await list(staff)
  const linked = done(await act(staff, member, 'link', { customerId: 701 }))
  assert.match((await join(w, 5550002, 'Sokha', '+855 12 345 678')).reply, /already has an account/, 'nothing opens before staff act')

  const freed = done(await act(staff, linked, 'new_telegram', { note: 'showed the identity card' }))
  assert.equal(freed.telegram, false)
  assert.equal((await browser.me()).account, null, 'whoever holds the old Telegram is out')
  assert.match((await join(w, 5550003, 'Other', '+855 12 555 444')).reply, /Done/, 'another phone is another person')
  const back = await join(w, 5550002, 'Sokha', '+855 12 345 678')
  assert.equal(back.status, 'signed_in')
  const [row] = w.rows('SELECT id, telegram_user_id, contact_id FROM portal_accounts WHERE phone = ?', '012345678')
  assert.deepEqual(row, { id: member.id, telegram_user_id: 5550002, contact_id: 701 }, 'the same account, points and history with it')
  assert.match((await join(w, 5550004, 'Late', '+855 12 345 678')).reply, /already has an account/, 'only once')

  const again = (await list(staff)).find((each) => each.id === member.id)
  done(await act(staff, again, 'new_telegram'))
  w.later(86_401)
  assert.match((await join(w, 5550005, 'Tomorrow', '+855 12 345 678')).reply, /already has an account/, 'not after a day: a number can have a new owner')
}

checks['a new Telegram and a new number: staff change the number in Contacts, New Telegram takes it, the same account opens'] = async (w) => {
  const staff = w.staff('sok', EDITOR)
  customer(w, 701, 'Sokha Chan', '012345678')
  const { browser } = await join(w, 5550001, 'Sokha', '+855 12 345 678')
  await browser.request('/api/portal/account/wishlist', { method: 'PUT', body: { items: [{ id: 7 }] } })
  const [member] = await list(staff)
  const linked = done(await act(staff, member, 'link', { customerId: 701 }))
  const saved = await staff.put('/api/customers/701', { name: 'Sokha Chan', phone: '012 777 666' })
  assert.equal(saved.status, 200, saved.text)
  const [shown] = await list(staff)
  assert.deepEqual([shown.phone, shown.customer.phone], ['012345678', '012777666'], 'the window can say which number will count')
  assert.notEqual((await browser.me()).account, null, 'a changed number in Contacts signs nobody out')

  // He tried by himself first: his second account holds the new number, so staff are told, and nothing has happened yet.
  await join(w, 5550002, 'Sokha', '+855 12 777 666')
  refused(await act(staff, linked, 'new_telegram'), 'member_phone_taken')
  assert.notEqual((await browser.me()).account, null)
  assert.deepEqual((await history(staff, linked)).map((each) => each.action), ['link'])
  const second = (await list(staff)).find((each) => each.id !== member.id)
  done(await act(staff, second, 'close'))

  const freed = done(await act(staff, linked, 'new_telegram', { note: 'showed the identity card' }))
  assert.deepEqual([freed.phone, freed.telegram, freed.suggestions], ['012777666', false, []])
  assert.match((await join(w, 5550003, 'New owner of the old number', '+855 12 345 678')).reply, /Done/, 'the old number is free')
  const back = await join(w, 5550002, 'Sokha', '+855 12 777 666')
  assert.equal(back.status, 'signed_in')
  assert.match((await back.browser.get('/api/portal/account/wishlist')).text, /7/, 'the saved list is there')
  assert.deepEqual(w.rows('SELECT telegram_user_id, contact_id, phone FROM portal_accounts WHERE id = ?', member.id), [{ telegram_user_id: 5550002, contact_id: 701, phone: '012777666' }])
}

checks['New Telegram keeps the number when Contacts has none, or the member is not linked; an unproved number links to nobody'] = async (w) => {
  const staff = w.staff('sok', EDITOR)
  customer(w, 701, 'Sokha Chan', '012345678')
  await join(w, 5550001, 'Sokha', '+855 12 345 678')
  const [member] = await list(staff)
  assert.equal(done(await act(staff, member, 'new_telegram')).phone, '012345678')
  assert.equal((await join(w, 5550002, 'Sokha', '+855 12 345 678')).status, 'signed_in')
  const linked = done(await act(staff, (await list(staff))[0], 'link', { customerId: 701 }))
  w.raw.prepare("UPDATE customers SET phone = '', phone_normalized = '' WHERE id = 701").run()
  assert.equal(done(await act(staff, linked, 'new_telegram')).phone, '012345678')

  w.raw.prepare("UPDATE customers SET phone = '012777666', phone_normalized = '012777666' WHERE id = 701").run()
  const waiting = done(await act(staff, (await list(staff))[0], 'new_telegram'))
  const free = done(await act(staff, waiting, 'unlink'))
  assert.deepEqual([free.phone, free.suggestions], ['012777666', []])
  refused(await act(staff, free, 'link', { customerId: 701 }), 'member_link_refused')
}

checks['New Telegram ends the old password too: whoever knew it is out; a pause leaves it'] = async (w) => {
  const staff = w.staff('sok', EDITOR)
  customer(w, 701, 'Sokha Chan', '012345678')
  await join(w, 5550001, 'Sokha', '+855 12 345 678')
  let member = done(await act(staff, (await list(staff))[0], 'link', { customerId: 701 }))
  const given = await staff.post('/api/customers/701/portal-reset', {})
  assert.equal(given.status, 200, given.text)
  const opens = async () => {
    const browser = w.browser()
    await browser.post('/api/portal/auth/signin', { identifier: 'Sokha', phone: '012345678', password: given.json.temporaryPassword, consent: true, ageConfirmed: true, consentLocale: 'en' })
    return Boolean((await browser.me()).account)
  }
  assert.equal(await opens(), true, 'control: the password works')
  member = done(await act(staff, done(await act(staff, member, 'pause')), 'resume'))
  assert.equal(await opens(), true, 'and still after a pause')
  done(await act(staff, member, 'new_telegram'))
  assert.equal(await opens(), false)
  assert.equal((await join(w, 5550002, 'Sokha', '+855 12 345 678')).status, 'signed_in')
  assert.equal(await opens(), false, 'nor when the new Telegram has taken the account')
}

checks['no other step of staff opens an account to a new Telegram'] = async (w) => {
  const staff = w.staff('sok', EDITOR)
  w.raw.prepare("INSERT INTO portal_accounts (id, name, phone, member_code, status) VALUES (90, 'Password Member', '012000999', 'W-7KQ4-M9XD', 'active')").run()
  const [member] = await list(staff)
  done(await act(staff, done(await act(staff, member, 'pause')), 'resume'))
  assert.match((await join(w, 5550001, 'Someone', '+855 12 000 999')).reply, /already has an account/)
  assert.deepEqual(w.rows('SELECT telegram_user_id FROM portal_accounts WHERE id = 90'), [{ telegram_user_id: null }])
}

checks['close: the number is free for its new owner, the sessions end, the history stays'] = async (w) => {
  const staff = w.staff('sok', EDITOR)
  customer(w, 701, 'Sokha Chan', '012345678')
  const { browser } = await join(w, 5550001, 'Sokha', '+855 12 345 678')
  const [member] = await list(staff)
  await browser.request('/api/portal/account/wishlist', { method: 'PUT', body: { items: [{ id: 1 }] } })
  const closed = done(await act(staff, done(await act(staff, member, 'link', { customerId: 701 })), 'close', { note: 'number has a new owner' }))
  assert.equal(closed.status, 'closed')
  assert.equal(closed.phone, null)
  assert.equal(closed.customer, null)
  assert.equal((await browser.me()).account, null)
  assert.deepEqual(w.rows('SELECT telegram_user_id, wishlist_json, cart_json, password_hash, email, contact_id FROM portal_accounts WHERE id = ?', member.id),
    [{ telegram_user_id: null, wishlist_json: null, cart_json: null, password_hash: null, email: null, contact_id: null }])
  assert.equal((await list(staff)).length, 0, 'a closed member leaves the usual list')
  assert.deepEqual((await list(staff, '?state=closed')).map((each) => each.id), [member.id])
  refused(await act(staff, closed, 'new_telegram'), 'member_new_telegram_refused')
  assert.match((await join(w, 5550009, 'New Owner', '+855 12 345 678')).reply, /Done/)
  const [owner] = await list(staff)
  assert.notEqual(owner.id, member.id)
  assert.deepEqual(owner.suggestions.map((each) => each.id), [701])
  assert.deepEqual((await history(staff, member)).map((each) => each.action), ['close', 'link'])
}

checks['who may do what'] = async (w) => {
  const [editor, viewer, cashier] = [w.staff('sok', EDITOR), w.staff('dara', VIEWER), w.staff('pos', { pos: true })]
  await join(w, 5550001, 'Sokha', '+855 12 345 678')
  const [member] = await list(viewer)
  assert.equal((await act(viewer, member, 'pause')).status, 403)
  assert.equal((await cashier.get(MEMBERS)).status, 403)
  assert.equal((await act(cashier, member, 'pause')).status, 403)
  assert.equal((await w.send(`https://admin.example.test${MEMBERS}`)).status, 401)
  assert.equal((await w.send(`https://shop.example.test${MEMBERS}`)).status, 404, 'never on the shop host')
  assert.equal((await act(editor, member, 'constructor')).status, 400)
  assert.equal((await editor.post(`${MEMBERS}/9999/actions`, { action: 'pause', version: 1 })).status, 404)
  done(await act(editor, member, 'pause'))
}

const faults = [
  ['last seen is the last visit, not the sign-in; empty when no device is signed in', 'routes/portalMembers.ts', "(SELECT MAX(strftime('%Y-%m-%dT%H:%M:%fZ', s.last_seen_at)) FROM portal_sessions s WHERE s.account_id = a.id) AS last_seen_at", 'a.last_seen_at'],
  ['a member is linked only to a customer with the phone Telegram proved', 'routes/portalMembers.ts', ' AND c.phone_normalized = portal_accounts.phone', ''],
  ['a member is linked only to a customer with the phone Telegram proved', 'routes/portalMembers.ts', 'AND contact_id IS NULL AND telegram_user_id IS NOT NULL AND EXISTS', 'AND contact_id IS NULL AND EXISTS'],
  ['New Telegram keeps the number when Contacts has none, or the member is not linked; an unproved number links to nobody', 'routes/portalMembers.ts', 'AND contact_id IS NULL AND telegram_user_id IS NOT NULL AND EXISTS', 'AND contact_id IS NULL AND telegram_verified_at IS NOT NULL AND EXISTS'],
  ['New Telegram keeps the number when Contacts has none, or the member is not linked; an unproved number links to nobody', 'routes/portalMembers.ts', "COALESCE((SELECT NULLIF(c.phone_normalized, '') FROM", 'COALESCE((SELECT c.phone_normalized FROM'],
  ['a new Telegram and a new number: staff change the number in Contacts, New Telegram takes it, the same account opens', 'routes/portalMembers.ts', "if (unique[1].startsWith('portal_accounts.phone'))", 'if (false)'],
  // Two guards, each enough alone: the counter the step starts from, and the one line a number has in the history. The fault takes both.
  ['two people at once: the first counts, the second is told', 'routes/portalMembers.ts', 'AND link_version = @version AND contact_id IS @before', 'AND contact_id IS @before', ['link_version = @next, updated_at', 'link_version = link_version + 1, updated_at']],
  ['a history that is ahead of the member, as an older backup leaves it: every step works, and of two people at once the second is still told', 'routes/portalMembers.ts', 'MAX(m.link_version, COALESCE((SELECT MAX(e.link_version) FROM portal_member_events e WHERE e.account_id = m.id), 0)) + 1', 'm.link_version + 1'],
  ['two members, one customer: the customer belongs to the first', 'routes/portalMembers.ts', 'if (!unique) throw error', 'throw error'],
  ['a lost Telegram: after staff checked the person, the same phone opens the same account, once and within a day', 'lib/portalTelegramJoin.ts', "AND e.action = 'new_telegram' AND datetime(e.created_at) > datetime(@now, @reopen_window)", "AND e.action = 'new_telegram'"],
  ['New Telegram ends the old password too: whoever knew it is out; a pause leaves it', 'routes/portalMembers.ts', 'telegram_user_id = NULL, password_hash = NULL, phone', 'telegram_user_id = NULL, phone'],
  ['no other step of staff opens an account to a new Telegram', 'lib/portalTelegramJoin.ts', "AND e.action = 'new_telegram' AND", 'AND'],
  ['a lost Telegram: after staff checked the person, the same phone opens the same account, once and within a day', 'routes/portalMembers.ts', "AND telegram_verified_at IS NOT NULL\", signsOut: true", 'AND telegram_verified_at IS NOT NULL"'],
  ['who may do what', 'routes/portalMembers.ts', "if (getActionTier(user, 'contacts', 'edit') !== 'full')", 'if (false)'],
]

async function main() {
  const real = await createSigninWorld()
  let failed = 0
  for (const [name, check] of Object.entries(checks)) {
    try { await real.run(check); console.log(`ok  ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}\n${error.stack}`) }
  }
  await real.run(async (w) => {
    const staff = w.staff('sok', { all: true })
    const [members, nothing] = [await staff.get(MEMBERS), await staff.get('/api/no-such-address')]
    assert.deepEqual([members.status, members.text, members.headers], [nothing.status, nothing.text, nothing.headers])
  }, { switchValue: null })
  console.log('ok  before the switch was ever used, the address does not exist for staff either')
  if (failed) { process.exitCode = 1; console.error(`${failed} of ${Object.keys(checks).length} failed`); return }

  for (const [name, file, from, to, ...more] of faults) {
    const faulty = await createSigninWorld({ [file]: [[from, to], ...more] })
    let caught = null
    try { await faulty.run(checks[name]) } catch (error) { caught = error }
    assert.ok(caught, `a fault stayed green: ${file}: ${from}`)
  }
  console.log(`${Object.keys(checks).length} checks passed; ${faults.length} planted faults were each caught`)
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
